import { useContext, useSyncExternalStore } from 'react'
import { WindowManagerContext } from './context'
import type {
  WindowConfig,
  WindowFrameHandle,
  WindowManagerHandle,
} from './types'

interface ManagerEntry {
  id: string
  handle: WindowManagerHandle
}

const registry = new Map<string, ManagerEntry>()
const listeners = new Set<() => void>()

let defaultId: string | null = null
let explicitDefaultId: string | null = null
let managerSeq = 0

export function notifyRegistry(): void {
  for (const listener of listeners) listener()
}

export function subscribeRegistry(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function nextManagerId(): string {
  managerSeq += 1
  return `wm_${managerSeq}`
}

export function registerManager(
  id: string,
  handle: WindowManagerHandle,
  isDefault = false,
): void {
  registry.set(id, { id, handle })

  if (isDefault) {
    if (explicitDefaultId && explicitDefaultId !== id) {
      console.warn(`[window] multiple default WindowManager instances; "${id}" takes over`)
    }
    explicitDefaultId = id
    defaultId = id
  } else if (!explicitDefaultId) {
    // 未显式指定时，最近挂载的实例为默认
    defaultId = id
  }

  notifyRegistry()
}

export function unregisterManager(id: string, handle: WindowManagerHandle): void {
  const entry = registry.get(id)
  if (!entry || entry.handle !== handle) return

  registry.delete(id)

  if (defaultId === id) {
    if (explicitDefaultId === id) explicitDefaultId = null
    if (explicitDefaultId && registry.has(explicitDefaultId)) {
      defaultId = explicitDefaultId
    } else {
      const ids = Array.from(registry.keys())
      defaultId = ids.length > 0 ? ids[ids.length - 1] : null
    }
  }

  notifyRegistry()
}

/** 获取管理器；省略 id 时返回默认管理器。不会抛错。 */
export function getWindowManager(id?: string): WindowManagerHandle | undefined {
  const key = id ?? defaultId
  if (!key) return undefined
  return registry.get(key)?.handle
}

/** 组件内获取非空管理器 handle；找不到时抛错。 */
export function useWindowManager(id?: string): WindowManagerHandle {
  const context = useContext(WindowManagerContext)
  const stored = useSyncExternalStore(
    subscribeRegistry,
    () => getWindowManager(id),
    () => undefined,
  )

  const handle = context && (!id || context.id === id) ? context.handle : stored
  if (!handle) {
    throw new Error(
      id
        ? `useWindowManager("${id}") could not find a mounted WindowManager`
        : 'useWindowManager() must be used inside a WindowManager',
    )
  }
  return handle
}

/**
 * 订阅式获取窗口句柄。
 * 窗口挂载/卸载或管理器注册变化时会触发重渲染。
 */
export function useWindow(
  windowId: string,
  managerId?: string,
): WindowFrameHandle | undefined {
  const context = useContext(WindowManagerContext)

  return useSyncExternalStore(
    subscribeRegistry,
    () => {
      if (managerId) return getWindowManager(managerId)?.get(windowId)
      if (context) return context.handle.get(windowId)
      return getWindow(windowId)
    },
    () => undefined,
  )
}

/** 动态创建窗口；无管理器时返回 null 并 warn */
export function openWindow(cfg: WindowConfig, managerId?: string): string | null {
  const manager = getWindowManager(managerId)
  if (!manager || !manager.isAlive()) {
    console.warn('[window] openWindow() called without a live WindowManager')
    return null
  }
  return manager.open(cfg)
}

/** 获取任意窗口句柄 */
export function getWindow(
  windowId: string,
  managerId?: string,
): WindowFrameHandle | undefined {
  return getWindowManager(managerId)?.get(windowId)
}

/** 关闭指定窗口（走 onBeforeClose 流程） */
export function closeWindow(windowId: string, managerId?: string): Promise<boolean> {
  const manager = getWindowManager(managerId)
  if (!manager || !manager.isAlive()) {
    console.warn('[window] closeWindow() called without a live WindowManager')
    return Promise.resolve(false)
  }
  return manager.close(windowId)
}
