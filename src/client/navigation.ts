import type { KnowledgeMap, KnowledgeNode, MapLayout, ViewLayout } from '../shared/map-types.ts'
import type { Heights } from '../shared/layout.ts'
import { nodeHeight, viewBounds } from '../shared/layout.ts'
import type { Camera, ReadingLocation, ReadingState } from './reading-state.ts'
import { validReadingLocation } from './reading-state.ts'
export type HistoryDirection = 'back' | 'forward'
const readingLocation = (state: ReadingState): ReadingLocation => ({
  viewId: state.viewId,
  selectedNodeId: state.selectedNodeId,
  detailHidden: state.detailHidden,
  detailScroll: state.detailScroll,
  focusSource: state.focusSource,
  camera: state.cameras[state.viewId],
})
export function recordReadingNavigation(state: ReadingState, next: ReadingState): ReadingState {
  // 笔记属于当前页面状态；仅切换导图视图才新增历史。
  if (state.viewId === next.viewId)
    return next
  return {
    ...next,
    history: {
      back: [...(state.history?.back ?? []), readingLocation(state)],
      forward: [],
    },
  }
}
export function historyReading(
  state: ReadingState,
  map: KnowledgeMap,
  direction: HistoryDirection,
): ReadingState | undefined {
  const history = state.history ?? { back: [], forward: [] }
  const available = history[direction].filter(location =>
    validReadingLocation(map, location),
  )
  // 跳过升级前留下的同视图笔记历史。
  while (available.at(-1)?.viewId === state.viewId) available.pop()
  const target = available.at(-1)
  if (!target) return
  const opposite = direction === 'back' ? 'forward' : 'back'
  const cameras = { ...state.cameras }
  if (target.camera) cameras[target.viewId] = target.camera
  else delete cameras[target.viewId]
  return {
    ...state,
    viewId: target.viewId,
    selectedNodeId: target.selectedNodeId,
    detailHidden: target.detailHidden,
    detailScroll: target.detailScroll,
    focusSource: target.focusSource,
    cameras,
    history: {
      ...history,
      [direction]: available.slice(0, -1),
      [opposite]: [...history[opposite], readingLocation(state)],
    },
  }
}
export type FitScope = 'group' | 'all'

export function fitCameraForView(
  layout: ViewLayout,
  heights: Heights,
  viewport: { width: number; height: number },
  scope: FitScope = 'group',
): Camera {
  const bounds = viewBounds(layout, heights)
  const firstGroup = layout.groups[0]
  const maxGroupWidth = layout.groups.reduce((max, group) => Math.max(max, group.width), 0)
  const useGroup = scope === 'group' && !!firstGroup && maxGroupWidth > 0
  const targetWidth = useGroup ? maxGroupWidth : Math.max(1, bounds.width)
  const alignWidth = useGroup ? firstGroup.width : targetWidth
  const originX = useGroup ? firstGroup.x : bounds.x
  const padX = Math.min(112, Math.max(56, viewport.width * 0.16))
  const zoom = Math.max(
    0.02,
    Math.min(0.9, Math.max(1, viewport.width - padX) / targetWidth),
  )
  const usableHeight = Math.max(120, viewport.height - 64)
  const scaledHeight = bounds.height * zoom
  const x = (viewport.width - alignWidth * zoom) / 2 - originX * zoom
  const y = scaledHeight <= usableHeight
    ? (usableHeight - scaledHeight) / 2 - bounds.y * zoom
    : 24 - bounds.y * zoom
  return { zoom, x, y }
}
export function neighborFocusZoom(
  viewLayout: ViewLayout | undefined,
  heights: Heights,
  viewport: { width: number; height: number },
): number {
  const fitZoom = viewLayout ? fitCameraForView(viewLayout, heights, viewport, 'group').zoom : 1
  return Math.min(2.5, fitZoom + 0.1)
}
export function focusNodeCamera(
  current: Camera | undefined,
  viewLayout: ViewLayout | undefined,
  heights: Heights,
  viewport: { width: number; height: number },
  inspectorWidth: number,
  nodeId: string,
): Camera | undefined {
  const position = viewLayout?.nodes.find((n) => n.nodeId === nodeId)
  if (!position || !viewLayout) return current
  const visibleWidth =
    viewport.width - inspectorWidth >= 180
      ? viewport.width - inspectorWidth
      : viewport.width
  const usableHeight = Math.max(120, viewport.height - 64)
  const base = current ?? fitCameraForView(viewLayout, heights, viewport, 'group')
  const zoom = Math.max(0.02, Math.min(2.5, base.zoom))
  const rawHeight = nodeHeight(heights, viewLayout.viewId, position.nodeId)
  const nodeW = position.width * zoom
  const nodeH = rawHeight * zoom
  const centerX = base.x + (position.x + position.width / 2) * zoom
  const centerY = base.y + (position.y + rawHeight / 2) * zoom

  // 仅当目标节点不在可视画布中央舒适区时，以最小平移量将其带入该区域，避免强行居正导致邻近节点大量移出屏幕。
  const minCenterX = Math.min(visibleWidth * 0.5, Math.max(visibleWidth * 0.25, nodeW / 2 + 16))
  const maxCenterX = Math.max(visibleWidth * 0.5, Math.min(visibleWidth * 0.75, visibleWidth - nodeW / 2 - 16))
  const minCenterY = Math.min(usableHeight * 0.5, Math.max(usableHeight * 0.24, nodeH / 2 + 16))
  const maxCenterY = Math.max(usableHeight * 0.5, Math.min(usableHeight * 0.76, usableHeight - nodeH / 2 - 16))

  const dx = centerX < minCenterX ? minCenterX - centerX : centerX > maxCenterX ? maxCenterX - centerX : 0
  const dy = centerY < minCenterY ? minCenterY - centerY : centerY > maxCenterY ? maxCenterY - centerY : 0

  if (dx === 0 && dy === 0 && current) return current
  return {
    zoom,
    x: base.x + dx,
    y: base.y + dy,
  }
}

export function focusNodeReading(
  state: ReadingState,
  viewId: string,
  nodeId: string,
  layout: MapLayout | undefined,
  heights: Heights,
  viewport: { width: number; height: number },
  inspectorWidth: number,
): ReadingState {
  const nextBase: ReadingState = {
    ...state,
    viewId,
    selectedNodeId: nodeId,
    detailHidden: false,
    detailScroll: state.viewId === viewId && state.selectedNodeId === nodeId ? state.detailScroll : 0,
    focusSource: nodeId,
  }
  const viewLayout = layout?.views.find((v) => v.viewId === viewId)
  const nextCamera = focusNodeCamera(
    state.cameras[viewId],
    viewLayout,
    heights,
    viewport,
    inspectorWidth,
    nodeId,
  )
  if (!nextCamera || nextCamera === state.cameras[viewId]) return nextBase
  return {
    ...nextBase,
    cameras: {
      ...state.cameras,
      [viewId]: nextCamera,
    },
  }
}

export function targetReading(
  state: ReadingState,
  viewId: string,
  nodeId: string | undefined,
  layout: MapLayout | undefined,
  heights: Heights,
  viewport: { width: number; height: number },
  targetZoom?: number,
): ReadingState {
  const next = {
    ...state,
    viewId,
    selectedNodeId: nodeId,
    detailHidden: false,
    detailScroll: state.viewId === viewId && state.selectedNodeId === nodeId ? state.detailScroll : 0,
    focusSource: nodeId,
  }
  const position = layout?.views
    .find((v) => v.viewId === viewId)
    ?.nodes.find((n) => n.nodeId === nodeId)
  if (!position) return next
  const zoom = targetZoom !== undefined
    ? Math.max(0.02, Math.min(2.5, targetZoom))
    : Math.min(1.4, Math.max(state.cameras[viewId]?.zoom ?? 1, 1.05))
  return {
    ...next,
    cameras: {
      ...state.cameras,
      [viewId]: {
        zoom,
        x: viewport.width * 0.46 - (position.x + position.width / 2) * zoom,
        y:
          viewport.height * 0.5 -
          (position.y + nodeHeight(heights, viewId, position.nodeId) / 2) *
            zoom,
      },
    },
  }
}
export function viewPath(map: KnowledgeMap, viewId: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const views = new Map(map.views.map((v) => [v.id, v]))
  let current = views.get(viewId)
  while (current) {
    if (seen.has(current.id)) throw new Error('视图父级成环')
    seen.add(current.id)
    result.unshift(current.id)
    current =
      current.parentViewId === null
        ? undefined
        : views.get(current.parentViewId)
  }
  return result
}
export const nodeDestination = (node: KnowledgeNode, currentViewId: string) =>
  node.childViewId && node.childViewId !== currentViewId
    ? node.childViewId
    : undefined
export class NavigationTransition {
  private timer?: ReturnType<typeof setTimeout>
  private target?: string
  private phase: 'idle' | 'out' | 'in' = 'idle'
  private alive = true
  navigate(
    target: string,
    reduced: boolean,
    setPhase: (phase: 'idle' | 'out' | 'in') => void,
    commit: (id: string) => void,
  ) {
    this.target = target
    if (reduced) {
      clearTimeout(this.timer)
      commit(target)
      this.phase = 'idle'
      setPhase('idle')
      return
    }
    if (this.phase === 'out') return
    clearTimeout(this.timer)
    this.phase = 'out'
    setPhase('out')
    this.timer = setTimeout(() => {
      if (!this.alive || !this.target) return
      commit(this.target)
      this.phase = 'in'
      setPhase('in')
      this.timer = setTimeout(() => {
        if (this.alive) {
          this.phase = 'idle'
          setPhase('idle')
        }
      }, 320)
    }, 180)
  }
  dispose() {
    this.alive = false
    clearTimeout(this.timer)
  }
}
