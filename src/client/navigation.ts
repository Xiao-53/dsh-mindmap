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

export function visibleViewportWidth(viewportWidth: number, inspectorWidth = 0): number {
  const inset = Math.max(0, inspectorWidth)
  return inset > 0 && viewportWidth - inset >= 180
    ? viewportWidth - inset
    : viewportWidth
}

export function fitCameraForView(
  layout: ViewLayout,
  heights: Heights,
  viewport: { width: number; height: number },
  scope: FitScope = 'group',
  inspectorWidth = 0,
): Camera {
  const bounds = viewBounds(layout, heights)
  const firstGroup = layout.groups[0]
  const maxGroupWidth = layout.groups.reduce((max, group) => Math.max(max, group.width), 0)
  const useGroup = scope === 'group' && !!firstGroup && maxGroupWidth > 0
  const targetWidth = useGroup ? maxGroupWidth : Math.max(1, bounds.width)
  const alignWidth = useGroup ? firstGroup.width : targetWidth
  const originX = useGroup ? firstGroup.x : bounds.x
  const visibleWidth = visibleViewportWidth(viewport.width, inspectorWidth)
  const padX = Math.min(112, Math.max(32, visibleWidth * 0.16))
  const zoom = Math.max(
    0.02,
    Math.min(0.9, Math.max(1, visibleWidth - padX) / targetWidth),
  )
  const usableHeight = Math.max(120, viewport.height - 64)
  const scaledHeight = bounds.height * zoom
  const x = (visibleWidth - alignWidth * zoom) / 2 - originX * zoom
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
type Range = readonly [min: number, max: number]

const FOCUS_SAFE_PAD = 16
const FOCUS_COMFORT_X: Range = [0.25, 0.75]
// 垂直方向遮挡远少于右侧详情栏，放宽舒适区以减少点击时的上下跳动。
const FOCUS_COMFORT_Y: Range = [0.12, 0.88]
const FOCUS_GROUP_COMFORT_X: Range = [0.12, 0.88]
const FOCUS_GROUP_COMFORT_Y: Range = [0.08, 0.92]
// 主节点与全部直连节点均已完整可见时的内层小舒适区容差（相对可视宽/高比例）。
const FOCUS_INNER_DEADZONE_X = 0.12
const FOCUS_INNER_DEADZONE_Y = 0.26
const FOCUS_TARGET_WEIGHT = 0.45
const FOCUS_OTHER_WEIGHT = 0.34

const clampValue = (value: number, [min, max]: Range) =>
  Math.max(min, Math.min(max, value))

const inRange = (value: number, [min, max]: Range) =>
  value >= min - 1e-6 && value <= max + 1e-6

function intersectRange(a: Range | undefined, b: Range): Range | undefined {
  if (!a) return undefined
  const min = Math.max(a[0], b[0])
  const max = Math.min(a[1], b[1])
  return min <= max ? [min, max] : undefined
}

function boxCameraRange(
  worldMin: number,
  worldMax: number,
  screenMin: number,
  screenMax: number,
  zoom: number,
): Range | undefined {
  const min = screenMin - worldMin * zoom
  const max = screenMax - worldMax * zoom
  return min <= max ? [min, max] : undefined
}

function nodeComfortCameraRange(
  worldCenter: number,
  scaledSize: number,
  viewportSize: number,
  comfortRatio: Range,
  zoom: number,
): Range {
  const half = viewportSize * 0.5
  const minCenter = Math.min(half, Math.max(viewportSize * comfortRatio[0], scaledSize / 2 + FOCUS_SAFE_PAD))
  const maxCenter = Math.max(half, Math.min(viewportSize * comfortRatio[1], viewportSize - scaledSize / 2 - FOCUS_SAFE_PAD))
  return [minCenter - worldCenter * zoom, maxCenter - worldCenter * zoom]
}

function resolveAxisCamera({
  basePos,
  groupBoxMin,
  groupBoxMax,
  safeMin,
  safeMax,
  staySafeRange,
  moveRange,
  idealPos,
  innerDeadzone,
  zoom,
}: {
  basePos: number
  groupBoxMin: number
  groupBoxMax: number
  safeMin: number
  safeMax: number
  staySafeRange: Range
  moveRange: Range
  idealPos: number
  innerDeadzone: number
  zoom: number
}): number {
  const targetCam = clampValue(idealPos, moveRange)
  const groupAllVisible =
    basePos + groupBoxMin * zoom >= safeMin - 1e-6 &&
    basePos + groupBoxMax * zoom <= safeMax + 1e-6

  // 1) 主节点偏出有效保护区，或存在直接相连节点落在安全可视区外：直接移向最优落点 targetCam。
  if (!inRange(basePos, staySafeRange) || !groupAllVisible) {
    return Math.abs(targetCam - basePos) < 1e-6 ? basePos : targetCam
  }

  // 2) 主节点与全部相连节点均已完整可见：仅当语义落点超出内层小舒适区时，柔和拉回内边界。
  const delta = targetCam - basePos
  if (Math.abs(delta) <= innerDeadzone + 1e-6) return basePos
  const nudged = delta > 0 ? targetCam - innerDeadzone : targetCam + innerDeadzone
  return clampValue(nudged, moveRange)
}

function connectedNodesInView(
  map: KnowledgeMap | undefined,
  viewId: string,
  nodeId: string,
): Set<string> {
  const result = new Set<string>()
  if (!map) return result
  const view = map.views.find((v) => v.id === viewId)
  if (!view) return result
  const relationIds = new Set(view.relationIds)
  for (const relation of map.relations) {
    if (!relationIds.has(relation.id)) continue
    if (relation.fromNodeId === nodeId && relation.toNodeId !== nodeId) {
      result.add(relation.toNodeId)
    } else if (relation.toNodeId === nodeId && relation.fromNodeId !== nodeId) {
      result.add(relation.fromNodeId)
    }
  }
  return result
}

export function focusNodeCamera(
  current: Camera | undefined,
  viewLayout: ViewLayout | undefined,
  heights: Heights,
  viewport: { width: number; height: number },
  inspectorWidth: number,
  nodeId: string,
  connectedNodeIds?: Iterable<string>,
): Camera | undefined {
  const position = viewLayout?.nodes.find((n) => n.nodeId === nodeId)
  if (!position || !viewLayout) return current
  const visibleWidth = visibleViewportWidth(viewport.width, inspectorWidth)
  const usableHeight = Math.max(120, viewport.height - 64)
  const base = current ?? fitCameraForView(viewLayout, heights, viewport, 'group', inspectorWidth)
  const zoom = Math.max(0.02, Math.min(2.5, base.zoom))

  const boxes = viewLayout.nodes.map((node) => {
    const h = nodeHeight(heights, viewLayout.viewId, node.nodeId)
    return {
      nodeId: node.nodeId,
      x1: node.x,
      x2: node.x + node.width,
      y1: node.y,
      y2: node.y + h,
      cx: node.x + node.width / 2,
      cy: node.y + h / 2,
      w: node.width,
      h,
    }
  })
  const target = boxes.find((b) => b.nodeId === nodeId)!
  const connectedSet = new Set(connectedNodeIds ?? [])
  connectedSet.delete(nodeId)
  const neighborBoxes = boxes.filter((b) => connectedSet.has(b.nodeId))
  const groupBoxes = [target, ...neighborBoxes]
  const otherBoxes = boxes.filter((b) => b.nodeId !== nodeId && !connectedSet.has(b.nodeId))

  let groupMinX = target.x1
  let groupMaxX = target.x2
  let groupMinY = target.y1
  let groupMaxY = target.y2
  for (const box of groupBoxes) {
    groupMinX = Math.min(groupMinX, box.x1)
    groupMaxX = Math.max(groupMaxX, box.x2)
    groupMinY = Math.min(groupMinY, box.y1)
    groupMaxY = Math.max(groupMaxY, box.y2)
  }

  // 1) 四档单轴相机可行区间：
  // 邻域舒适框∩主节点舒适区 -> 邻域安全框∩主节点舒适区 -> 邻域完整进安全可视区 -> 主节点舒适区硬底线。
  const targetRangeX = nodeComfortCameraRange(target.cx, target.w * zoom, visibleWidth, FOCUS_COMFORT_X, zoom)
  const targetRangeY = nodeComfortCameraRange(target.cy, target.h * zoom, usableHeight, FOCUS_COMFORT_Y, zoom)

  const safeMinX = Math.min(visibleWidth * 0.5, FOCUS_SAFE_PAD)
  const safeMaxX = Math.max(visibleWidth * 0.5, visibleWidth - FOCUS_SAFE_PAD)
  const safeMinY = Math.min(usableHeight * 0.5, FOCUS_SAFE_PAD)
  const safeMaxY = Math.max(usableHeight * 0.5, usableHeight - FOCUS_SAFE_PAD)

  const groupComfortMinX = Math.max(safeMinX, visibleWidth * FOCUS_GROUP_COMFORT_X[0])
  const groupComfortMaxX = Math.min(safeMaxX, visibleWidth * FOCUS_GROUP_COMFORT_X[1])
  const groupComfortMinY = Math.max(safeMinY, usableHeight * FOCUS_GROUP_COMFORT_Y[0])
  const groupComfortMaxY = Math.min(safeMaxY, usableHeight * FOCUS_GROUP_COMFORT_Y[1])

  const groupSafeRawX = boxCameraRange(groupMinX, groupMaxX, safeMinX, safeMaxX, zoom)
  const groupSafeRawY = boxCameraRange(groupMinY, groupMaxY, safeMinY, safeMaxY, zoom)

  const groupComfortRangeX = intersectRange(
    boxCameraRange(groupMinX, groupMaxX, groupComfortMinX, groupComfortMaxX, zoom),
    targetRangeX,
  )
  const groupSafeRangeX = intersectRange(groupSafeRawX, targetRangeX)
  const groupComfortRangeY = intersectRange(
    boxCameraRange(groupMinY, groupMaxY, groupComfortMinY, groupComfortMaxY, zoom),
    targetRangeY,
  )
  const groupSafeRangeY = intersectRange(groupSafeRawY, targetRangeY)

  const staySafeRangeX = groupSafeRangeX ?? groupSafeRawX ?? targetRangeX
  const staySafeRangeY = groupSafeRangeY ?? groupSafeRawY ?? targetRangeY
  const moveRangeX = groupComfortRangeX ?? groupSafeRangeX ?? groupSafeRawX ?? targetRangeX
  const moveRangeY = groupComfortRangeY ?? groupSafeRangeY ?? groupSafeRawY ?? targetRangeY

  // 2) 语义重心：邻域装得下时取包围盒中点，装不下时按距离衰减优先照顾近距直连节点，再融合周边无关节点。
  const decayRadius = Math.max(240, Math.max(visibleWidth, usableHeight) / (2 * zoom))
  const decaySq = decayRadius * decayRadius
  const weightedNeighborCenter = () => {
    let sumW = 0
    let sumX = 0
    let sumY = 0
    for (const box of neighborBoxes) {
      const dx = box.cx - target.cx
      const dy = box.cy - target.cy
      const w = 1 / (1 + (dx * dx + dy * dy) / decaySq)
      sumW += w
      sumX += box.cx * w
      sumY += box.cy * w
    }
    return sumW > 0 ? { x: sumX / sumW, y: sumY / sumW } : { x: target.cx, y: target.cy }
  }
  const hasConnected = neighborBoxes.length > 0
  const nearNeighbor = hasConnected && (!groupSafeRawX || !groupSafeRawY) ? weightedNeighborCenter() : undefined
  const groupCenterX = !hasConnected
    ? target.cx
    : target.cx * FOCUS_TARGET_WEIGHT +
      (groupSafeRawX ? (groupMinX + groupMaxX) / 2 : nearNeighbor!.x) * (1 - FOCUS_TARGET_WEIGHT)
  const groupCenterY = !hasConnected
    ? target.cy
    : target.cy * FOCUS_TARGET_WEIGHT +
      (groupSafeRawY ? (groupMinY + groupMaxY) / 2 : nearNeighbor!.y) * (1 - FOCUS_TARGET_WEIGHT)

  let otherCenterX = groupCenterX
  let otherCenterY = groupCenterY
  if (otherBoxes.length > 0) {
    const otherDecayRadius = Math.max(320, (Math.max(visibleWidth, usableHeight) * 0.75) / zoom)
    const otherDecaySq = otherDecayRadius * otherDecayRadius
    let sumW = 0
    let sumX = 0
    let sumY = 0
    for (const box of otherBoxes) {
      const dx = box.cx - target.cx
      const dy = box.cy - target.cy
      const w = 1 / (1 + (dx * dx + dy * dy) / otherDecaySq)
      sumW += w
      sumX += box.cx * w
      sumY += box.cy * w
    }
    if (sumW > 0) {
      const rawOtherX = sumX / sumW
      const rawOtherY = sumY / sumW
      const maxPullX = (visibleWidth * 0.65) / zoom
      const maxPullY = (usableHeight * 0.65) / zoom
      otherCenterX = groupCenterX + clampValue(rawOtherX - groupCenterX, [-maxPullX, maxPullX])
      otherCenterY = groupCenterY + clampValue(rawOtherY - groupCenterY, [-maxPullY, maxPullY])
    }
  }

  // 当邻域本身已超出安全可视区时，不再让无关节点抢占画布空间。
  const alphaX = otherBoxes.length > 0 && groupSafeRawX ? FOCUS_OTHER_WEIGHT : 0
  const alphaY = otherBoxes.length > 0 && groupSafeRawY ? FOCUS_OTHER_WEIGHT : 0
  const focusWorldX = groupCenterX * (1 - alphaX) + otherCenterX * alphaX
  const focusWorldY = groupCenterY * (1 - alphaY) + otherCenterY * alphaY

  const idealX = visibleWidth * 0.5 - focusWorldX * zoom
  const idealY = usableHeight * 0.5 - focusWorldY * zoom

  const nextX = resolveAxisCamera({
    basePos: base.x,
    groupBoxMin: groupMinX,
    groupBoxMax: groupMaxX,
    safeMin: safeMinX,
    safeMax: safeMaxX,
    staySafeRange: staySafeRangeX,
    moveRange: moveRangeX,
    idealPos: idealX,
    innerDeadzone: visibleWidth * FOCUS_INNER_DEADZONE_X,
    zoom,
  })
  const nextY = resolveAxisCamera({
    basePos: base.y,
    groupBoxMin: groupMinY,
    groupBoxMax: groupMaxY,
    safeMin: safeMinY,
    safeMax: safeMaxY,
    staySafeRange: staySafeRangeY,
    moveRange: moveRangeY,
    idealPos: idealY,
    innerDeadzone: usableHeight * FOCUS_INNER_DEADZONE_Y,
    zoom,
  })

  if (nextX === base.x && nextY === base.y && zoom === base.zoom && current) return current
  return {
    zoom,
    x: nextX,
    y: nextY,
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
  map?: KnowledgeMap,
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
    connectedNodesInView(map, viewId, nodeId),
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
