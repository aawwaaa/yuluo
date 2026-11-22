/* eslint-disable react-hooks/refs, react-hooks/set-state-in-effect -- 拖拽/缩放需要直接读写 ref 与 DOM 以避免每帧重渲染 */
import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react'

import { WindowFrameInternalContext, WindowManagerContext } from './context'
import type { WindowFrameApi } from './context'
import {
  computeMaxRect,
  constrainRect,
  getBoundaryElement,
  measureBoundary,
  rectsEqual,
  resizeRect,
} from './geometry'
import type { BoundaryRect, SizeLimits } from './geometry'
import type {
  ResizeEdge,
  TitleBarButton,
  WindowFrameContext,
  WindowFrameHandle,
  WindowFrameProps,
  WindowRect,
  WindowState,
} from './types'

import './window.css'

const DEFAULT_RECT: WindowRect = { x: 40, y: 40, width: 480, height: 320 }
const DEFAULT_MIN_WIDTH = 200
const DEFAULT_MIN_HEIGHT = 120
const TITLEBAR_HEIGHT = 30
const ALL_EDGES: ResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

let frameSeq = 0
const nextFrameId = () => `wf_${++frameSeq}`

const hasOwn = <T extends object>(obj: T, key: PropertyKey) =>
  Object.prototype.hasOwnProperty.call(obj, key)

const NOOP_SUBSCRIBE = () => () => {}
const ZERO = () => 0

const IconMinimize = () => (
  <svg className="wf-icon" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M2 6h8" />
  </svg>
)

const IconMaximize = () => (
  <svg className="wf-icon" viewBox="0 0 12 12" aria-hidden="true">
    <rect x="2" y="2" width="8" height="8" />
  </svg>
)

const IconRestore = () => (
  <svg className="wf-icon" viewBox="0 0 12 12" aria-hidden="true">
    <rect x="2" y="4" width="6" height="6" />
    <path d="M4 4V2h6v6H8" />
  </svg>
)

const IconClose = () => (
  <svg className="wf-icon" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
  </svg>
)

export const WindowFrame = forwardRef<WindowFrameHandle, WindowFrameProps>(
  function WindowFrame(props, ref) {
    const manager = useContext(WindowManagerContext)

    const managerRef = useRef(manager)
    managerRef.current = manager

    const idRef = useRef(props.id ?? nextFrameId())
    const id = props.id ?? idRef.current

    // ---------- 可被 replace / setXxx 覆盖的配置 ----------
    const [overrides, setOverrides] = useState<Partial<WindowFrameProps>>({})
    const cfg: WindowFrameProps = { ...props, ...overrides }
    const cfgRef = useRef(cfg)
    cfgRef.current = cfg

    const title = cfg.title ?? ''
    const titleRef = useRef(title)
    titleRef.current = title

    // 受控 title：父级更新 title 时清除命令式覆盖
    const prevTitleProp = useRef(props.title)
    useEffect(() => {
      if (prevTitleProp.current === props.title) return
      prevTitleProp.current = props.title
      setOverrides((prev) => {
        if (!hasOwn(prev, 'title')) return prev
        const next = { ...prev }
        delete next.title
        return next
      })
    }, [props.title])

    // ---------- 初始矩形 ----------
    const initialRectRef = useRef<WindowRect | null>(null)
    if (initialRectRef.current === null) {
      const base: WindowRect = { ...DEFAULT_RECT, ...props.defaultRect }
      const managerAtMount = managerRef.current
      const needsCascade =
        props.defaultRect?.x === undefined || props.defaultRect?.y === undefined
      const cascade =
        managerAtMount && needsCascade
          ? managerAtMount.getCascadeIndex(id) * managerAtMount.cascadeOffset
          : 0
      if (props.defaultRect?.x === undefined) base.x = DEFAULT_RECT.x + cascade
      if (props.defaultRect?.y === undefined) base.y = DEFAULT_RECT.y + cascade
      initialRectRef.current = base
    }

    const rectRef = useRef<WindowRect>(initialRectRef.current)
    const restoreRectRef = useRef<WindowRect>({ ...initialRectRef.current })
    const lastNonMinimizedRef = useRef<WindowState>('normal')

    // ---------- 状态 ----------
    const [internalState, setInternalState] = useState<WindowState>(
      props.defaultState ?? 'normal',
    )
    const internalStateRef = useRef(internalState)
    internalStateRef.current = internalState
    const state: WindowState = props.state ?? internalState
    if (state !== 'minimized') lastNonMinimizedRef.current = state

    const [, setRectVersion] = useState(0)
    const bumpRect = useCallback(() => setRectVersion((v) => v + 1), [])

    const [closed, setClosed] = useState(false)
    const closedRef = useRef(closed)
    closedRef.current = closed

    const [blurred, setBlurred] = useState(false)
    const [localActive, setLocalActive] = useState(false)
    const [interacting, setInteracting] = useState(false)

    const rootRef = useRef<HTMLDivElement>(null)
    const bodyRef = useRef<HTMLDivElement>(null)
    const draggingRef = useRef(false)
    const resizingRef = useRef(false)
    const closingRef = useRef(false)
    const unmountedRef = useRef(false)

    // ---------- 几何 ----------
    const getLimits = useCallback((): SizeLimits => {
      const p = cfgRef.current
      return {
        minWidth: p.minWidth ?? DEFAULT_MIN_WIDTH,
        minHeight: p.minHeight ?? DEFAULT_MIN_HEIGHT,
        maxWidth: p.maxWidth ?? Infinity,
        maxHeight: p.maxHeight ?? Infinity,
      }
    }, [])

    const getBoundary = useCallback((): BoundaryRect => {
      const m = managerRef.current
      return measureBoundary({
        boundary: cfgRef.current.boundary ?? m?.boundary,
        frameEl: rootRef.current,
        containerEl: m?.containerRef.current,
        padding: m?.padding ?? 0,
      })
    }, [])

    const stateRef = useRef(state)
    stateRef.current = state

    const applyRectToDom = useCallback(
      (rect: WindowRect, nextState: WindowState = stateRef.current) => {
        const el = rootRef.current
        if (!el) return
        el.style.left = `${rect.x}px`
        el.style.top = `${rect.y}px`
        el.style.width = `${rect.width}px`
        el.style.height =
          nextState === 'minimized' ? `${TITLEBAR_HEIGHT}px` : `${rect.height}px`
      },
      [],
    )

    const readRect = useCallback((): WindowRect => {
      if (draggingRef.current || resizingRef.current) return { ...rectRef.current }
      const controlled = cfgRef.current.rect
      return controlled ? { ...rectRef.current, ...controlled } : { ...rectRef.current }
    }, [])

    const getState = useCallback(
      (): WindowState => cfgRef.current.state ?? internalStateRef.current,
      [],
    )

    const handleRef = useRef<WindowFrameHandle>(null as unknown as WindowFrameHandle)

    const getCtx = useCallback(
      (rectOverride?: WindowRect, stateOverride?: WindowState): WindowFrameContext => ({
        id,
        title: titleRef.current,
        state: stateOverride ?? (cfgRef.current.state ?? internalStateRef.current),
        rect: rectOverride ?? readRect(),
        frame: handleRef.current,
      }),
      [id, readRect],
    )

    // ---------- 状态切换 ----------
    const syncRectForState = useCallback(
      (next: WindowState, prev: WindowState) => {
        const boundary = getBoundary()
        const limits = getLimits()

        if (next === 'maximized') {
          const shouldSave =
            prev === 'normal' ||
            (prev === 'minimized' && lastNonMinimizedRef.current !== 'maximized')
          if (shouldSave) restoreRectRef.current = { ...rectRef.current }
          const max = computeMaxRect(boundary)
          rectRef.current = max
          applyRectToDom(max, next)
          bumpRect()
          cfgRef.current.onRectCommit?.(max, getCtx(max, next))
        } else if (next === 'normal') {
          if (
            prev === 'maximized' ||
            (prev === 'minimized' && lastNonMinimizedRef.current === 'maximized')
          ) {
            const restored = constrainRect(
              restoreRectRef.current,
              boundary,
              limits,
              cfgRef.current.constrain !== false,
            )
            rectRef.current = restored
            applyRectToDom(restored, next)
            bumpRect()
            cfgRef.current.onRectCommit?.(restored, getCtx(restored, next))
          }
        }

        if (next !== 'minimized') lastNonMinimizedRef.current = next
      },
      [applyRectToDom, bumpRect, getBoundary, getCtx, getLimits],
    )

    const changeState = useCallback(
      (next: WindowState) => {
        const p = cfgRef.current
        const prev = getState()
        if (next === prev) return
        if (next === 'maximized' && p.onBeforeMaximize && p.onBeforeMaximize() === false) return
        if (next === 'minimized' && p.onBeforeMinimize && p.onBeforeMinimize() === false) return

        // 受控 state：只通知，由父级回写
        if (p.state !== undefined) {
          p.onStateChange?.(next, prev, getCtx(undefined, next))
          return
        }

        syncRectForState(next, prev)
        internalStateRef.current = next
        setInternalState(next)
      },
      [getCtx, getState, syncRectForState],
    )

    // 非受控 state 变化回调
    const prevStateRef = useRef(state)
    useEffect(() => {
      const prev = prevStateRef.current
      if (prev === state) return
      prevStateRef.current = state
      if (cfgRef.current.state === undefined) {
        cfgRef.current.onStateChange?.(state, prev, getCtx())
      }
    }, [state, getCtx])

    // 受控 state 由父级改变时同步矩形
    const prevControlledStateRef = useRef<WindowState | undefined>(props.state)
    useEffect(() => {
      if (props.state === undefined) return
      const prev = prevControlledStateRef.current
      prevControlledStateRef.current = props.state
      if (prev === props.state) return
      syncRectForState(props.state, prev ?? internalStateRef.current)
    }, [props.state, syncRectForState])

    // 初始最大化 / 约束
    useLayoutEffect(() => {
      const boundary = getBoundary()
      if (boundary.width <= 0 && boundary.height <= 0) return

      if (stateRef.current === 'maximized') {
        restoreRectRef.current = { ...rectRef.current }
        const max = computeMaxRect(boundary)
        rectRef.current = max
        applyRectToDom(max)
      } else if (cfgRef.current.constrain !== false) {
        const next = constrainRect(rectRef.current, boundary, getLimits())
        if (!rectsEqual(next, rectRef.current)) {
          rectRef.current = next
          applyRectToDom(next)
        }
      }
      bumpRect()
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    // 最大化时跟随边界变化
    useEffect(() => {
      if (state !== 'maximized') return

      const onResize = () => {
        const max = computeMaxRect(getBoundary())
        rectRef.current = max
        applyRectToDom(max)
        bumpRect()
      }

      window.addEventListener('resize', onResize)
      let observer: ResizeObserver | null = null
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(onResize)
        const m = managerRef.current
        if (m?.containerRef.current) observer.observe(m.containerRef.current)
        const boundaryEl = getBoundaryElement(
          cfgRef.current.boundary ?? m?.boundary,
          rootRef.current,
        )
        if (boundaryEl && boundaryEl !== m?.containerRef.current) observer.observe(boundaryEl)
      }

      return () => {
        window.removeEventListener('resize', onResize)
        observer?.disconnect()
      }
    }, [state, applyRectToDom, bumpRect, getBoundary])

    const focus = useCallback(() => {
      if (closedRef.current) return
      setBlurred(false)
      const m = managerRef.current
      if (m) {
        m.focusWindow(id)
      } else {
        setLocalActive(true)
        rootRef.current?.focus({ preventScroll: true })
      }
    }, [id])

    const blur = useCallback(() => {
      setBlurred(true)
      if (!managerRef.current) setLocalActive(false)
      rootRef.current?.blur()
    }, [])

    // ---------- 拖拽 ----------
    const beginDrag = useCallback(
      (event: ReactPointerEvent<HTMLElement>) => {
        const p = cfgRef.current
        if (event.button !== 0 || p.draggable === false) return
        if (stateRef.current === 'maximized' || closedRef.current || draggingRef.current) return

        const target = event.target as HTMLElement
        if (target.closest('[data-no-drag]')) return
        if (target.closest('button, input, textarea, select, a, [contenteditable="true"]')) return

        event.preventDefault()
        focus()

        draggingRef.current = true
        setInteracting(true)

        const startX = event.clientX
        const startY = event.clientY
        const startRect = { ...rectRef.current }
        const boundary = getBoundary()
        const limits = getLimits()
        const constrain = p.constrain !== false

        let raf = 0
        let latestX = startX
        let latestY = startY

        const apply = () => {
          raf = 0
          const next = constrainRect(
            {
              ...startRect,
              x: startRect.x + (latestX - startX),
              y: startRect.y + (latestY - startY),
            },
            boundary,
            limits,
            constrain,
          )
          if (rectsEqual(next, rectRef.current)) return
          rectRef.current = next
          applyRectToDom(next)
          cfgRef.current.onRectChange?.(next, getCtx(next))
        }

        const onMove = (ev: PointerEvent) => {
          latestX = ev.clientX
          latestY = ev.clientY
          if (!raf) raf = requestAnimationFrame(apply)
        }

        const finish = () => {
          if (raf) {
            cancelAnimationFrame(raf)
            raf = 0
          }
          apply()
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
          draggingRef.current = false
          setInteracting(false)
          const committed = { ...rectRef.current }
          bumpRect()
          cfgRef.current.onRectCommit?.(committed, getCtx(committed))
        }

        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      },
      [applyRectToDom, bumpRect, focus, getBoundary, getCtx, getLimits],
    )

    // ---------- 缩放 ----------
    const beginResize = useCallback(
      (edge: ResizeEdge, event: ReactPointerEvent<HTMLElement>) => {
        const p = cfgRef.current
        if (event.button !== 0 || p.resizable === false) return
        if (stateRef.current === 'maximized' || closedRef.current) return

        event.preventDefault()
        event.stopPropagation()
        focus()

        resizingRef.current = true
        setInteracting(true)

        const startX = event.clientX
        const startY = event.clientY
        const startRect = { ...rectRef.current }
        const boundary = getBoundary()
        const limits = getLimits()
        const constrain = p.constrain !== false

        let raf = 0
        let latestX = startX
        let latestY = startY

        const apply = () => {
          raf = 0
          const next = resizeRect(
            startRect,
            edge,
            latestX - startX,
            latestY - startY,
            boundary,
            limits,
            constrain,
          )
          if (rectsEqual(next, rectRef.current)) return
          rectRef.current = next
          applyRectToDom(next)
          cfgRef.current.onRectChange?.(next, getCtx(next))
        }

        const onMove = (ev: PointerEvent) => {
          latestX = ev.clientX
          latestY = ev.clientY
          if (!raf) raf = requestAnimationFrame(apply)
        }

        const finish = () => {
          if (raf) {
            cancelAnimationFrame(raf)
            raf = 0
          }
          apply()
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
          resizingRef.current = false
          setInteracting(false)
          const committed = { ...rectRef.current }
          bumpRect()
          cfgRef.current.onRectCommit?.(committed, getCtx(committed))
        }

        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      },
      [applyRectToDom, bumpRect, focus, getBoundary, getCtx, getLimits],
    )

    // ---------- 命令式 API ----------
    const setRect = useCallback(
      (partial: Partial<WindowRect>) => {
        const next = constrainRect(
          { ...rectRef.current, ...partial },
          getBoundary(),
          getLimits(),
          cfgRef.current.constrain !== false,
        )

        if (getState() === 'maximized') {
          restoreRectRef.current = next
          return
        }

        rectRef.current = next
        applyRectToDom(next)
        bumpRect()
        cfgRef.current.onRectChange?.(next, getCtx(next))
        cfgRef.current.onRectCommit?.(next, getCtx(next))
      },
      [applyRectToDom, bumpRect, getBoundary, getCtx, getLimits, getState],
    )

    const setTitle = useCallback((value: ReactNode) => {
      setOverrides((prev) => ({ ...prev, title: value }))
    }, [])

    const setButtons = useCallback((buttons: TitleBarButton[]) => {
      setOverrides((prev) => ({ ...prev, titleBarButtons: buttons }))
    }, [])

    const setBody = useCallback((node: ReactNode) => {
      setOverrides((prev) => ({ ...prev, children: node }))
    }, [])

    const replace = useCallback(
      (patch: Partial<WindowFrameProps>) => {
        if (!patch) return
        const { rect, state: nextState, ...rest } = patch
        delete rest.id
        if (Object.keys(rest).length > 0) {
          setOverrides((prev) => ({ ...prev, ...rest }))
        }
        if (rect) setRect(rect)
        if (nextState) changeState(nextState)
      },
      [changeState, setRect],
    )

    const notifyUnmount = useCallback(() => {
      if (unmountedRef.current) return
      unmountedRef.current = true
      cfgRef.current.onUnmount?.(getCtx())
    }, [getCtx])

    const close = useCallback(async (): Promise<boolean> => {
      if (closedRef.current || closingRef.current) return false
      closingRef.current = true
      try {
        const before = cfgRef.current.onBeforeClose
        if (before) {
          const ok = await before()
          if (!ok) return false
        }
        cfgRef.current.onClose?.(getCtx())
        closedRef.current = true
        setClosed(true)
        managerRef.current?.notifyClosed(id)
        notifyUnmount()
        return true
      } finally {
        closingRef.current = false
      }
    }, [getCtx, id, notifyUnmount])

    const handle = useMemo<WindowFrameHandle>(
      () => ({
        close,
        minimize: () => changeState('minimized'),
        maximize: () => changeState('maximized'),
        restore: () => {
          const current = getState()
          if (current === 'maximized') changeState('normal')
          else if (current === 'minimized') changeState(lastNonMinimizedRef.current)
        },
        setState: changeState,
        toggleMaximize: () => {
          const current = getState()
          changeState(current === 'maximized' ? 'normal' : 'maximized')
        },
        getState,
        setRect,
        getRect: readRect,
        getRestoreRect: () =>
          getState() === 'maximized' ? { ...restoreRectRef.current } : { ...rectRef.current },
        setTitle,
        getTitle: () => titleRef.current,
        focus,
        blur,
        setButtons,
        setBody,
        replace,
        getElement: () => rootRef.current,
        getBodyElement: () => bodyRef.current,
      }),
      [
        blur,
        changeState,
        close,
        focus,
        getState,
        readRect,
        replace,
        setButtons,
        setBody,
        setRect,
        setTitle,
      ],
    )

    handleRef.current = handle
    useImperativeHandle(ref, () => handle, [handle])

    // ---------- 注册 / 生命周期 ----------
    useLayoutEffect(() => {
      const m = managerRef.current
      if (!m) return
      return m.registerWindow(id, handle)
    }, [id, handle])

    useEffect(() => {
      unmountedRef.current = false
      cfgRef.current.onMount?.(getCtx())
      return () => {
        notifyUnmount()
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    // ---------- 激活态 ----------
    // 订阅管理器层级变化：声明式子窗口不会因父级重渲染而更新，需要主动同步 zIndex / active
    useSyncExternalStore(
      manager?.subscribeOrder ?? NOOP_SUBSCRIBE,
      manager?.getOrderVersion ?? ZERO,
      ZERO,
    )

    const managerActive = manager ? manager.isActive(id) : false

    useEffect(() => {
      if (managerActive) setBlurred(false)
    }, [managerActive])

    const active = cfg.active ?? (manager ? managerActive && !blurred : localActive)

    const prevActiveRef = useRef(false)
    useEffect(() => {
      if (prevActiveRef.current === active) return
      prevActiveRef.current = active
      if (active) cfgRef.current.onFocus?.(getCtx())
      else cfgRef.current.onBlur?.(getCtx())
    }, [active, getCtx])

    // ---------- 键盘 ----------
    const onKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape' && cfgRef.current.escToClose) {
          event.stopPropagation()
          void close()
          return
        }
        if (event.key !== 'Tab') return

        const root = rootRef.current
        if (!root) return
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null)

        if (focusables.length === 0) {
          event.preventDefault()
          root.focus()
          return
        }

        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const current = document.activeElement as HTMLElement | null

        if (event.shiftKey) {
          if (current === first || current === root || !current || !root.contains(current)) {
            event.preventDefault()
            last.focus()
          }
        } else if (current === last || current === root || !current || !root.contains(current)) {
          event.preventDefault()
          first.focus()
        }
      },
      [close],
    )

    // ---------- 渲染 ----------
    if (closed && (cfg.unmountOnClose ?? true)) return null

    const api: WindowFrameApi = { ...getCtx(), ...handle }
    const renderedRect = readRect()
    const displayHeight = state === 'minimized' ? TITLEBAR_HEIGHT : renderedRect.height
    const transitionEnabled = (cfg.transition ?? true) && !interacting
    const duration = cfg.transitionDuration ?? 180
    const zIndex = cfg.zIndex ?? (manager ? manager.getZIndex(id) : 1)

    const rootStyle: CSSProperties & Record<string, string | number> = {
      left: renderedRect.x,
      top: renderedRect.y,
      width: renderedRect.width,
      height: displayHeight,
      zIndex,
      transition: transitionEnabled
        ? `left ${duration}ms ease, top ${duration}ms ease, width ${duration}ms ease, height ${duration}ms ease`
        : 'none',
      '--wf-resize-size': `${cfg.resizeHandleSize ?? 6}px`,
      ...cfg.style,
    }

    const className = [
      'window-frame',
      active ? 'is-active' : '',
      state === 'maximized' ? 'is-maximized' : '',
      state === 'minimized' ? 'is-minimized' : '',
      closed ? 'is-closed' : '',
      interacting ? 'is-interacting' : '',
      cfg.className ?? '',
    ]
      .filter(Boolean)
      .join(' ')

    const renderButton = (button: TitleBarButton) => {
      if (button.hidden) return null
      return (
        <button
          key={button.key}
          type="button"
          className={`wf-btn${button.danger ? ' wf-btn-danger' : ''}`}
          title={button.title}
          aria-label={button.title ?? button.key}
          disabled={button.disabled}
          data-no-drag
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            focus()
            button.onClick?.(getCtx())
          }}
        >
          {button.icon}
        </button>
      )
    }

    const builtinButtons: TitleBarButton[] = []
    if (cfg.minimizable) {
      builtinButtons.push({
        key: '__minimize',
        title: '最小化',
        icon: <IconMinimize />,
        onClick: () => handle.minimize(),
      })
    }
    if (cfg.maximizable ?? true) {
      builtinButtons.push({
        key: '__maximize',
        title: state === 'maximized' ? '还原' : '最大化',
        icon: state === 'maximized' ? <IconRestore /> : <IconMaximize />,
        onClick: () => handle.toggleMaximize(),
      })
    }
    if (cfg.closable ?? true) {
      builtinButtons.push({
        key: '__close',
        title: '关闭',
        icon: <IconClose />,
        danger: true,
        onClick: () => {
          void handle.close()
        },
      })
    }

    const seenCustom = new Set<string>()
    const customButtons = (cfg.titleBarButtons ?? []).filter((button) => {
      if (seenCustom.has(button.key)) return false
      seenCustom.add(button.key)
      return !button.hidden
    })
    const byOrder = (a: TitleBarButton, b: TitleBarButton) => (a.order ?? 0) - (b.order ?? 0)
    const leftButtons = customButtons.filter((b) => b.align === 'left').sort(byOrder)
    const rightButtons = customButtons.filter((b) => b.align !== 'left').sort(byOrder)

    const defaultTitleBar = (
      <>
        {cfg.titleBarLeft != null && (
          <div className="wf-titlebar-left">{cfg.titleBarLeft}</div>
        )}
        {leftButtons.length > 0 && (
          <div className="wf-titlebar-left">{leftButtons.map(renderButton)}</div>
        )}
        <div className="wf-title">{title}</div>
        {cfg.titleBarRight != null && (
          <div className="wf-titlebar-right">{cfg.titleBarRight}</div>
        )}
        {rightButtons.length > 0 && (
          <div className="wf-titlebar-right">{rightButtons.map(renderButton)}</div>
        )}
        {builtinButtons.length > 0 && (
          <div className="wf-titlebar-right wf-titlebar-builtins">
            {builtinButtons.map(renderButton)}
          </div>
        )}
      </>
    )

    const titleBarContent = cfg.titleBarRender
      ? cfg.titleBarRender(getCtx(), defaultTitleBar)
      : defaultTitleBar

    const onTitleBarDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement
      if (target.closest('[data-no-drag], button, input, textarea, select, a')) return
      if (state === 'minimized') {
        handle.restore()
      } else if (cfg.maximizable ?? true) {
        handle.toggleMaximize()
      }
    }

    const onRootPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
      if (closedRef.current) return
      focus()
      const selector = cfgRef.current.dragHandleSelector
      if (selector) {
        const target = event.target as HTMLElement
        let matched = false
        try {
          matched = !!target.closest(selector)
        } catch {
          // 非法选择器忽略
        }
        if (matched && !target.closest('[data-no-drag]')) {
          beginDrag(event)
        }
      }
    }

    const bodyContent =
      typeof cfg.children === 'function' ? cfg.children(getCtx()) : cfg.children

    const resizeEdges = cfg.resizeEdges ?? ALL_EDGES
    const showResize =
      (cfg.resizable ?? true) && state !== 'maximized' && state !== 'minimized' && !closed
    const showTitleBar = cfg.showTitleBar ?? true
    const ariaLabel =
      typeof title === 'string' || typeof title === 'number' ? String(title) : undefined

    return (
      <WindowFrameInternalContext.Provider value={api}>
        <div
          ref={rootRef}
          className={className}
          style={rootStyle}
          role="dialog"
          aria-label={ariaLabel}
          tabIndex={-1}
          data-window-id={id}
          onPointerDown={onRootPointerDown}
          onFocus={() => focus()}
          onKeyDown={onKeyDown}
        >
          {showTitleBar && (
            <div
              className={`wf-titlebar${(cfg.draggable ?? true) ? ' is-draggable' : ''}`}
              onPointerDown={beginDrag}
              onDoubleClick={onTitleBarDoubleClick}
            >
              {titleBarContent}
            </div>
          )}

          {!(state === 'minimized' && cfg.unmountOnMinimize) && (
            <div
              ref={bodyRef}
              className={`wf-body${cfg.bodyClassName ? ` ${cfg.bodyClassName}` : ''}`}
              style={cfg.bodyStyle}
            >
              {bodyContent}
            </div>
          )}

          {showResize &&
            resizeEdges.map((edge) => (
              <div
                key={edge}
                className="wf-resize"
                data-edge={edge}
                role="separator"
                aria-orientation={
                  edge === 'n' || edge === 's'
                    ? 'horizontal'
                    : edge === 'e' || edge === 'w'
                      ? 'vertical'
                      : undefined
                }
                onPointerDown={(event) => beginResize(edge, event)}
              />
            ))}
        </div>
      </WindowFrameInternalContext.Provider>
    )
  },
)
