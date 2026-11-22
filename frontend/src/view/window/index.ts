export { WindowFrame } from './WindowFrame'
export { WindowManager } from './WindowManager'
export { useWindowFrame } from './context'
export {
  closeWindow,
  getWindow,
  getWindowManager,
  openWindow,
  useWindow,
  useWindowManager,
} from './registry'

export type {
  ResizeEdge,
  TitleBarButton,
  WindowBoundary,
  WindowConfig,
  WindowFrameContext,
  WindowFrameHandle,
  WindowFrameProps,
  WindowInstance,
  WindowManagerHandle,
  WindowManagerProps,
  WindowRect,
  WindowState,
} from './types'
