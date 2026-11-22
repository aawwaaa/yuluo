import type { ResizeEdge, WindowBoundary, WindowRect } from './types'

export const MIN_VISIBLE = 24

export interface BoundaryRect {
  left: number
  top: number
  width: number
  height: number
}

export interface SizeLimits {
  minWidth: number
  minHeight: number
  maxWidth: number
  maxHeight: number
}

export interface MeasureBoundaryOptions {
  boundary?: WindowBoundary
  /** 当前窗口根节点，用于推导 offsetParent */
  frameEl?: HTMLElement | null
  /** WindowManager 根节点；提供时坐标以它为原点 */
  containerEl?: HTMLElement | null
  padding?: number
}

export function clampSize(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

export function rectsEqual(a: WindowRect, b: WindowRect): boolean {
  return (
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  )
}

function resolveBoundaryElement(
  boundary: WindowBoundary | undefined,
  frameEl: HTMLElement | null,
): HTMLElement | null {
  if (!boundary) return null
  if (boundary === 'parent') {
    return (frameEl?.offsetParent as HTMLElement | null) ?? frameEl?.parentElement ?? null
  }
  if (boundary === 'viewport') return null
  if (typeof boundary === 'object' && 'current' in boundary) {
    return boundary.current
  }
  return boundary as HTMLElement
}

/** 供 ResizeObserver 等外部逻辑使用 */
export function getBoundaryElement(
  boundary: WindowBoundary | undefined,
  frameEl: HTMLElement | null,
): HTMLElement | null {
  return resolveBoundaryElement(boundary, frameEl)
}

/**
 * 计算边界矩形。返回值坐标以 WindowManager 根节点（若存在）或 offsetParent 为原点。
 */
export function measureBoundary(options: MeasureBoundaryOptions): BoundaryRect {
  const { boundary, frameEl, containerEl, padding = 0 } = options
  if (typeof window === 'undefined') {
    return { left: 0, top: 0, width: 0, height: 0 }
  }

  const originEl =
    containerEl ?? (frameEl?.offsetParent as HTMLElement | null) ?? frameEl?.parentElement ?? null
  const originRect = originEl?.getBoundingClientRect()
  const originLeft = originRect?.left ?? 0
  const originTop = originRect?.top ?? 0
  const pad = Math.max(0, padding)

  if (boundary === 'viewport') {
    return {
      left: -originLeft + pad,
      top: -originTop + pad,
      width: Math.max(0, window.innerWidth - pad * 2),
      height: Math.max(0, window.innerHeight - pad * 2),
    }
  }

  if (!boundary || boundary === 'parent') {
    const el = originEl
    return {
      left: pad,
      top: pad,
      width: Math.max(0, (el?.clientWidth ?? window.innerWidth) - pad * 2),
      height: Math.max(0, (el?.clientHeight ?? window.innerHeight) - pad * 2),
    }
  }

  const el = resolveBoundaryElement(boundary, frameEl ?? null)
  if (!el) {
    return {
      left: pad,
      top: pad,
      width: Math.max(0, (originEl?.clientWidth ?? window.innerWidth) - pad * 2),
      height: Math.max(0, (originEl?.clientHeight ?? window.innerHeight) - pad * 2),
    }
  }

  const rect = el.getBoundingClientRect()
  return {
    left: rect.left - originLeft + pad,
    top: rect.top - originTop + pad,
    width: Math.max(0, (el.clientWidth || rect.width) - pad * 2),
    height: Math.max(0, (el.clientHeight || rect.height) - pad * 2),
  }
}

export function computeMaxRect(boundary: BoundaryRect): WindowRect {
  return {
    x: boundary.left,
    y: boundary.top,
    width: Math.max(0, boundary.width),
    height: Math.max(0, boundary.height),
  }
}

/**
 * 约束窗口位置/尺寸。
 * constrain 时保证标题栏至少有 MIN_VISIBLE px 留在边界内。
 */
export function constrainRect(
  rect: WindowRect,
  boundary: BoundaryRect,
  limits: SizeLimits,
  constrain = true,
): WindowRect {
  const width = clampSize(rect.width, limits.minWidth, limits.maxWidth)
  const height = clampSize(rect.height, limits.minHeight, limits.maxHeight)

  if (!constrain || boundary.width <= 0 || boundary.height <= 0) {
    return { x: rect.x, y: rect.y, width, height }
  }

  const minX = boundary.left - width + MIN_VISIBLE
  const maxX = boundary.left + boundary.width - MIN_VISIBLE
  const minY = boundary.top
  const maxY = boundary.top + boundary.height - MIN_VISIBLE

  return {
    x: Math.min(Math.max(rect.x, minX), Math.max(minX, maxX)),
    y: Math.min(Math.max(rect.y, minY), Math.max(minY, maxY)),
    width,
    height,
  }
}

/** 根据拖动边/角计算新矩形，并受 min/max 与边界约束 */
export function resizeRect(
  start: WindowRect,
  edge: ResizeEdge,
  dx: number,
  dy: number,
  boundary: BoundaryRect,
  limits: SizeLimits,
  constrain = true,
): WindowRect {
  let { x, y, width, height } = start
  const right = start.x + start.width
  const bottom = start.y + start.height

  if (edge.includes('e')) {
    let next = clampSize(start.width + dx, limits.minWidth, limits.maxWidth)
    if (constrain && boundary.width > 0) {
      next = clampSize(
        next,
        limits.minWidth,
        Math.max(limits.minWidth, boundary.left + boundary.width - start.x),
      )
    }
    width = next
  }

  if (edge.includes('s')) {
    let next = clampSize(start.height + dy, limits.minHeight, limits.maxHeight)
    if (constrain && boundary.height > 0) {
      next = clampSize(
        next,
        limits.minHeight,
        Math.max(limits.minHeight, boundary.top + boundary.height - start.y),
      )
    }
    height = next
  }

  if (edge.includes('w')) {
    let next = clampSize(start.width - dx, limits.minWidth, limits.maxWidth)
    if (constrain && boundary.width > 0) {
      next = clampSize(
        next,
        limits.minWidth,
        Math.max(limits.minWidth, right - boundary.left),
      )
    }
    width = next
    x = right - width
  }

  if (edge.includes('n')) {
    let next = clampSize(start.height - dy, limits.minHeight, limits.maxHeight)
    if (constrain && boundary.height > 0) {
      next = clampSize(
        next,
        limits.minHeight,
        Math.max(limits.minHeight, bottom - boundary.top),
      )
    }
    height = next
    y = bottom - height
  }

  return { x, y, width, height }
}
