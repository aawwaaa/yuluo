import { createContext, useContext } from 'react'
import type { RefObject } from 'react'
import type {
  WindowBoundary,
  WindowFrameContext,
  WindowFrameHandle,
  WindowManagerHandle,
} from './types'

export interface WindowManagerContextValue {
  id: string
  handle: WindowManagerHandle
  boundary: WindowBoundary
  zIndexBase: number
  cascadeOffset: number
  padding: number
  containerRef: RefObject<HTMLDivElement | null>
  registerWindow: (id: string, handle: WindowFrameHandle) => () => void
  focusWindow: (id: string) => void
  notifyClosed: (id: string) => void
  getZIndex: (id: string) => number
  isActive: (id: string) => boolean
  /** 层叠排布索引（每个窗口实例稳定分配一次） */
  getCascadeIndex: (id: string) => number
  /** 订阅层级顺序变化，使声明式子窗口在置顶/失焦时重渲染 */
  subscribeOrder: (listener: () => void) => () => void
  getOrderVersion: () => number
}

export const WindowManagerContext = createContext<WindowManagerContextValue | null>(null)

export type WindowFrameApi = WindowFrameHandle & WindowFrameContext

export const WindowFrameInternalContext = createContext<WindowFrameApi | null>(null)

/** 在 WindowFrame 子树内获取当前窗口句柄（句柄 + 只读上下文快照） */
export function useWindowFrame(): WindowFrameApi {
  const value = useContext(WindowFrameInternalContext)
  if (!value) {
    throw new Error('useWindowFrame() must be used inside <WindowFrame>')
  }
  return value
}
