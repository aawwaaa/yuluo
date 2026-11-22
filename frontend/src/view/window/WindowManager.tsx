import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { WindowManagerContext } from './context'
import type { WindowManagerContextValue } from './context'
import {
  nextManagerId,
  notifyRegistry,
  registerManager,
  unregisterManager,
} from './registry'
import { WindowFrame } from './WindowFrame'
import type {
  WindowConfig,
  WindowFrameHandle,
  WindowInstance,
  WindowManagerHandle,
  WindowManagerProps,
  WindowRect,
} from './types'

import './window.css'

const DEFAULT_RECT: WindowRect = { x: 40, y: 40, width: 480, height: 320 }

let windowSeq = 0
const nextWindowId = () => `win_${++windowSeq}`

interface DynamicWindow {
  id: string
  config: WindowConfig
}

export const WindowManager = forwardRef<WindowManagerHandle, WindowManagerProps>(
  function WindowManager(props, ref) {
    const { default: isDefault = false } = props

    const idRef = useRef(props.managerId ?? nextManagerId())
    const id = props.managerId ?? idRef.current

    const propsRef = useRef(props)
    propsRef.current = props

    const containerRef = useRef<HTMLDivElement>(null)
    const aliveRef = useRef(true)
    const handlesRef = useRef(new Map<string, WindowFrameHandle>())
    const reservedIdsRef = useRef(new Set<string>())

    const [order, setOrder] = useState<string[]>([])
    const [dynamicWindows, setDynamicWindows] = useState<DynamicWindow[]>([])

    const orderRef = useRef(order)
    orderRef.current = order
    const dynamicRef = useRef(dynamicWindows)
    dynamicRef.current = dynamicWindows

    const boundary = props.boundary ?? 'viewport'
    const zIndexBase = props.zIndexBase ?? 1000
    const cascadeOffset = props.cascadeOffset ?? 24
    const padding = props.padding ?? 0

    const cascadeMapRef = useRef(new Map<string, number>())
    const cascadeSeqRef = useRef(0)

    const orderListenersRef = useRef(new Set<() => void>())
    const orderVersionRef = useRef(0)

    const subscribeOrder = useCallback((listener: () => void) => {
      orderListenersRef.current.add(listener)
      return () => {
        orderListenersRef.current.delete(listener)
      }
    }, [])

    const getOrderVersion = useCallback(() => orderVersionRef.current, [])

    const getCascadeIndex = useCallback((windowId: string) => {
      const existing = cascadeMapRef.current.get(windowId)
      if (existing !== undefined) return existing
      const index = cascadeSeqRef.current
      cascadeSeqRef.current += 1
      cascadeMapRef.current.set(windowId, index)
      return index
    }, [])

    const focusWindow = useCallback((windowId: string) => {
      setOrder((prev) => {
        if (!prev.includes(windowId)) return prev
        if (prev[prev.length - 1] === windowId) return prev
        return [...prev.filter((item) => item !== windowId), windowId]
      })
    }, [])

    const registerWindow = useCallback((windowId: string, handle: WindowFrameHandle) => {
      const existing = handlesRef.current.get(windowId)
      if (existing && existing !== handle) {
        console.warn(`[window] duplicate window id "${windowId}" in the same WindowManager`)
      }
      handlesRef.current.set(windowId, handle)
      reservedIdsRef.current.add(windowId)

      if (aliveRef.current) {
        setOrder((prev) => (prev.includes(windowId) ? prev : [...prev, windowId]))
      }
      notifyRegistry()

      return () => {
        if (handlesRef.current.get(windowId) === handle) {
          handlesRef.current.delete(windowId)
          reservedIdsRef.current.delete(windowId)
        }
        cascadeMapRef.current.delete(windowId)
        if (aliveRef.current) {
          setOrder((prev) => prev.filter((item) => item !== windowId))
        }
        notifyRegistry()
      }
    }, [])

    const notifyClosed = useCallback((windowId: string) => {
      handlesRef.current.delete(windowId)
      reservedIdsRef.current.delete(windowId)
      cascadeMapRef.current.delete(windowId)
      if (aliveRef.current) {
        setOrder((prev) => prev.filter((item) => item !== windowId))
        setDynamicWindows((prev) => prev.filter((item) => item.id !== windowId))
      }
      notifyRegistry()
    }, [])

    const getZIndex = useCallback((windowId: string) => {
      const index = orderRef.current.indexOf(windowId)
      const base = propsRef.current.zIndexBase ?? 1000
      return base + (index < 0 ? 0 : index + 1)
    }, [])

    const isActive = useCallback((windowId: string) => {
      const current = orderRef.current
      return current.length > 0 && current[current.length - 1] === windowId
    }, [])

    const listWindows = useCallback((): WindowInstance[] => {
      const ids = new Set<string>([
        ...orderRef.current,
        ...dynamicRef.current.map((item) => item.id),
      ])
      const result: WindowInstance[] = []

      for (const windowId of ids) {
        const handle = handlesRef.current.get(windowId)
        if (handle) {
          result.push({
            id: windowId,
            title: handle.getTitle(),
            state: handle.getState(),
            rect: handle.getRect(),
            zIndex: getZIndex(windowId),
          })
          continue
        }

        const entry = dynamicRef.current.find((item) => item.id === windowId)
        const config = entry?.config
        result.push({
          id: windowId,
          title: config?.title ?? '',
          state: config?.state ?? config?.defaultState ?? 'normal',
          rect: {
            ...DEFAULT_RECT,
            ...config?.defaultRect,
            ...config?.rect,
          },
          zIndex: getZIndex(windowId),
        })
      }

      return result.sort((a, b) => a.zIndex - b.zIndex)
    }, [getZIndex])

    const open = useCallback(
      (config: WindowConfig): string => {
        if (!aliveRef.current) {
          console.warn('[window] open() called on a disposed WindowManager')
          return ''
        }

        const windowId = config.id ?? nextWindowId()
        if (
          reservedIdsRef.current.has(windowId) ||
          handlesRef.current.has(windowId) ||
          dynamicRef.current.some((item) => item.id === windowId)
        ) {
          throw new Error(`Window "${windowId}" already exists in manager "${id}"`)
        }

        reservedIdsRef.current.add(windowId)
        setDynamicWindows((prev) => [
          ...prev,
          { id: windowId, config: { ...config, id: windowId } },
        ])
        return windowId
      },
      [id],
    )

    const close = useCallback(async (windowId: string): Promise<boolean> => {
      if (!aliveRef.current) {
        console.warn('[window] close() called on a disposed WindowManager')
        return false
      }

      const handle = handlesRef.current.get(windowId)
      if (handle) {
        const ok = await handle.close()
        if (ok && dynamicRef.current.some((item) => item.id === windowId)) {
          setDynamicWindows((prev) => prev.filter((item) => item.id !== windowId))
        }
        return ok
      }

      if (dynamicRef.current.some((item) => item.id === windowId)) {
        reservedIdsRef.current.delete(windowId)
        setDynamicWindows((prev) => prev.filter((item) => item.id !== windowId))
        notifyRegistry()
        return true
      }

      return false
    }, [])

    const replace = useCallback((windowId: string, patch: Partial<WindowConfig>) => {
      if (!aliveRef.current) {
        console.warn('[window] replace() called on a disposed WindowManager')
        return
      }

      setDynamicWindows((prev) =>
        prev.map((item) =>
          item.id === windowId
            ? { id: windowId, config: { ...item.config, ...patch, id: windowId } }
            : item,
        ),
      )
      handlesRef.current.get(windowId)?.replace(patch)
    }, [])

    const get = useCallback((windowId: string): WindowFrameHandle | undefined => {
      if (!aliveRef.current) return undefined
      return handlesRef.current.get(windowId)
    }, [])

    const closeAll = useCallback(async () => {
      const ids = Array.from(
        new Set<string>([
          ...orderRef.current,
          ...dynamicRef.current.map((item) => item.id),
        ]),
      )
      for (const windowId of ids) {
        await close(windowId)
      }
    }, [close])

    const handle = useMemo<WindowManagerHandle>(
      () => ({
        id,
        open,
        close,
        replace,
        update: replace,
        get,
        list: () => (aliveRef.current ? listWindows() : []),
        focus: (windowId: string) => {
          if (aliveRef.current) focusWindow(windowId)
        },
        closeAll,
        isAlive: () => aliveRef.current,
      }),
      [id, open, close, replace, get, listWindows, focusWindow, closeAll],
    )

    useImperativeHandle(ref, () => handle, [handle])

    useLayoutEffect(() => {
      aliveRef.current = true
      registerManager(id, handle, isDefault)
      return () => {
        aliveRef.current = false
        unregisterManager(id, handle)
      }
    }, [id, handle, isDefault])

    const activeId = order.length > 0 ? order[order.length - 1] : null
    const lastFocusRef = useRef<string | null>(null)
    useEffect(() => {
      if (activeId === lastFocusRef.current) return
      lastFocusRef.current = activeId
      if (activeId) propsRef.current.onWindowFocus?.(activeId)
    }, [activeId])

    const lastWindowsKeyRef = useRef('')
    useEffect(() => {
      const windows = listWindows()
      const key = windows.map((item) => item.id).join('|')
      if (key === lastWindowsKeyRef.current) return
      lastWindowsKeyRef.current = key
      propsRef.current.onWindowsChange?.(windows)
    }, [order, dynamicWindows, listWindows])

    useLayoutEffect(() => {
      orderVersionRef.current += 1
      for (const listener of orderListenersRef.current) listener()
    }, [order])

    const contextValue = useMemo<WindowManagerContextValue>(
      () => ({
        id,
        handle,
        boundary,
        zIndexBase,
        cascadeOffset,
        padding,
        containerRef,
        registerWindow,
        focusWindow,
        notifyClosed,
        getZIndex,
        isActive,
        getCascadeIndex,
        subscribeOrder,
        getOrderVersion,
      }),
      [
        id,
        handle,
        boundary,
        zIndexBase,
        cascadeOffset,
        padding,
        containerRef,
        registerWindow,
        focusWindow,
        notifyClosed,
        getZIndex,
        isActive,
        getCascadeIndex,
        subscribeOrder,
        getOrderVersion,
      ],
    )

    const managerClassName = ['window-manager', props.className].filter(Boolean).join(' ')

    return (
      <WindowManagerContext.Provider value={contextValue}>
        <div ref={containerRef} className={managerClassName} style={props.style}>
          {props.children}
          {dynamicWindows.map((item) => (
            <WindowFrame key={item.id} {...item.config} id={item.id} />
          ))}
        </div>
      </WindowManagerContext.Provider>
    )
  },
)
