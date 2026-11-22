import type { CSSProperties, ReactNode, RefObject } from 'react'

export type WindowState = 'normal' | 'maximized' | 'minimized'

/** 坐标与尺寸：x/y 为窗口左上角相对「容器左上角」的偏移（px），非 CSS transform 值 */
export interface WindowRect {
  x: number
  y: number
  width: number
  height: number
}

/** 可拖拽/缩放的边与角 */
export type ResizeEdge =
  | 'n' | 's' | 'e' | 'w'
  | 'ne' | 'nw' | 'se' | 'sw'

/** 拖动/缩放边界来源 */
export type WindowBoundary =
  | 'parent'
  | 'viewport'
  | HTMLElement
  | RefObject<HTMLElement | null>

export interface TitleBarButton {
  /** 唯一标识，重复会被忽略 */
  key: string
  /** 无障碍标签 & 悬浮提示 */
  title?: string
  icon?: ReactNode
  align?: 'left' | 'right'
  order?: number
  disabled?: boolean
  hidden?: boolean
  danger?: boolean
  /** 点击回调；返回 false 不阻止其它行为，仅作为语义约定 */
  onClick?: (ctx: WindowFrameContext) => void
}

/** 传入回调的只读上下文快照 */
export interface WindowFrameContext {
  id: string
  title: ReactNode
  state: WindowState
  rect: WindowRect
  /** 命令式句柄，便于在回调中操作窗口 */
  frame: WindowFrameHandle
}

export interface WindowFrameHandle {
  close: () => Promise<boolean>
  minimize: () => void
  maximize: () => void
  restore: () => void
  setState: (s: WindowState) => void
  toggleMaximize: () => void
  getState: () => WindowState
  setRect: (r: Partial<WindowRect>) => void
  getRect: () => WindowRect
  getRestoreRect: () => WindowRect
  setTitle: (t: ReactNode) => void
  getTitle: () => ReactNode
  focus: () => void
  blur: () => void
  setButtons: (buttons: TitleBarButton[]) => void
  setBody: (node: ReactNode) => void
  replace: (patch: Partial<WindowFrameProps>) => void
  getElement: () => HTMLElement | null
  getBodyElement: () => HTMLElement | null
}

export interface WindowFrameProps {
  /** 窗口唯一标识。在 WindowManager 内必须唯一。 */
  id?: string
  title?: ReactNode
  children?: ReactNode | ((ctx: WindowFrameContext) => ReactNode)
  className?: string
  style?: CSSProperties
  bodyClassName?: string
  bodyStyle?: CSSProperties

  rect?: Partial<WindowRect>
  defaultRect?: Partial<WindowRect>
  minWidth?: number
  minHeight?: number
  maxWidth?: number
  maxHeight?: number
  onRectChange?: (rect: WindowRect, ctx: WindowFrameContext) => void
  onRectCommit?: (rect: WindowRect, ctx: WindowFrameContext) => void

  state?: WindowState
  defaultState?: WindowState
  onStateChange?: (state: WindowState, prev: WindowState, ctx: WindowFrameContext) => void
  onFocus?: (ctx: WindowFrameContext) => void
  onBlur?: (ctx: WindowFrameContext) => void
  active?: boolean

  draggable?: boolean
  dragHandleSelector?: string
  resizable?: boolean
  resizeEdges?: ResizeEdge[]
  resizeHandleSize?: number
  closable?: boolean
  maximizable?: boolean
  minimizable?: boolean
  showTitleBar?: boolean
  unmountOnMinimize?: boolean
  unmountOnClose?: boolean

  titleBarButtons?: TitleBarButton[]
  titleBarLeft?: ReactNode
  titleBarRight?: ReactNode
  titleBarRender?: (ctx: WindowFrameContext, defaultNode: ReactNode) => ReactNode

  onBeforeClose?: () => boolean | Promise<boolean>
  onClose?: (ctx: WindowFrameContext) => void
  onBeforeMaximize?: () => boolean
  onBeforeMinimize?: () => boolean
  onMount?: (ctx: WindowFrameContext) => void
  onUnmount?: (ctx: WindowFrameContext) => void

  boundary?: WindowBoundary
  constrain?: boolean
  zIndex?: number
  transition?: boolean
  transitionDuration?: number
  /** Esc 是否触发关闭流程（默认 false） */
  escToClose?: boolean
}

export interface WindowConfig extends Omit<WindowFrameProps, 'id'> {
  /** 省略则自动生成；重复会在同一 manager 内抛错 */
  id?: string
}

export interface WindowInstance {
  id: string
  title: ReactNode
  state: WindowState
  rect: WindowRect
  zIndex: number
}

export interface WindowManagerHandle {
  readonly id: string
  open: (cfg: WindowConfig) => string
  close: (id: string) => Promise<boolean>
  replace: (id: string, cfg: Partial<WindowConfig>) => void
  update: (id: string, patch: Partial<WindowConfig>) => void
  get: (id: string) => WindowFrameHandle | undefined
  list: () => WindowInstance[]
  focus: (id: string) => void
  closeAll: () => Promise<void>
  isAlive: () => boolean
}

export interface WindowManagerProps {
  children?: ReactNode
  boundary?: WindowBoundary
  zIndexBase?: number
  cascadeOffset?: number
  onWindowFocus?: (id: string) => void
  onWindowsChange?: (windows: WindowInstance[]) => void
  /** 注册表 key，供 getWindowManager(id) 定位 */
  managerId?: string
  /** 标记为默认管理器（省略 id 时命中它） */
  default?: boolean
  /** 最大化时相对边界的内边距 */
  padding?: number
  className?: string
  style?: CSSProperties
}
