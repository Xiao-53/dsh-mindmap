import { inlineVisualText } from './inline-visual.ts'

// 圆点与连线共用画布坐标与渲染尺寸；箭头尖端停在输入圆外沿。
export const PORT_RADIUS = 3.5
export const INPUT_PORT_STROKE = 1
export const OUTPUT_PORT_STROKE = 2

// 精简连线路由内部几何常量：局部 O(E) 几何，不做全局采样避让；一般斜向连线允许从无关卡片下层穿过。
const INPUT_PORT_OUTER_RADIUS = 4
const ARROW_LENGTH = 8
const ARROW_HALF_WIDTH = 3.5
const STEM_LENGTH = 3
const ARROW_RETRACT = INPUT_PORT_OUTER_RADIUS + ARROW_LENGTH + STEM_LENGTH

const SINGLE_SIDE_TOP_OFFSET = 43
const PORT_INSET_Y = 18
const PORT_INSET_X = 20
const STRAIGHT_DEADZONE = 16
const MIN_STRAIGHT_SPAN = 24
const MAX_BEZIER_HANDLE = 110
const MAX_ARCH_HANDLE = 148
const HEAD_ON_ENTER_DEPTH = 18
const HEAD_ON_EXIT_DEPTH = 6
const ARCH_HYSTERESIS = 24
const PILL_MAX_WIDTH = 260
const PILL_HEIGHT = 22
const PILL_CARD_MARGIN = 4
const PILL_CANDIDATE_T: readonly number[] = [0.5, 0.38, 0.62, 0.28, 0.72, 0.2, 0.8, 0.14, 0.86]

// 014 局部路由精修常量：双向斜线滞回、彩虹拱桥分层、跨度感知外卡、平行偏置、顶/左护栏与短边胶囊。
const BIDIR_SLOPE_ENTER = 24
const BIDIR_SLOPE_EXIT = 12
const ARCH_LANE_STEP = 24
const MAX_ARCH_LANE_HANDLE = 180
const ARCH_LANE_SPAN_MARGIN = 8
const OUTER_SPAN_MARGIN = 16
const PARALLEL_BIAS_MIN_PERP = 32
const PARALLEL_BIAS_MAX = 18
const TOP_ARCH_GROUP_PROXIMITY = 80
const TOP_ARCH_GROUP_PENALTY = 60
const TOP_ARCH_TITLE_CLEARANCE = 36
const CANVAS_TOP_ARCH_MARGIN = 14
const CANVAS_LEFT_ARCH_MARGIN = 10
const PILL_PORT_MARGIN = 5
const SHORT_HORIZ_MIN_SPAN = 40
const SHORT_HORIZ_MAX_SPAN = 120
const SHORT_VERT_MAX_SPAN = 60
const SIDE_SADDLE_GAP = 10
const ARCH_NEIGHBOR_COST = 16
const ARCH_RAIL_PROXIMITY = 120

export type PortSide = 'left' | 'right' | 'top' | 'bottom'

export interface Point {
  x: number
  y: number
}

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface Port {
  nodeId: string
  side: PortSide
  other: string
  edgeIndex: number
  role: 'in' | 'out'
  x: number
  y: number
}

export interface EdgeRouteHint {
  sourceSide: PortSide
  targetSide: PortSide
  archActive?: boolean
  bidirFlipped?: boolean
}

export interface RoutingOptions {
  hints?: ReadonlyMap<string, EdgeRouteHint>
  dragging?: boolean
  outHints?: Map<string, EdgeRouteHint>
  groups?: readonly Rect[]
}

export interface PillPlacement extends Point {
  maxWidth?: number
}

export interface RoutedRelation {
  id: string
  fromNodeId: string
  toNodeId: string
  type: string
  label?: string
}

export interface SegmentInput {
  relation: RoutedRelation
  source: Port
  target: Port
  vertical: boolean
  self: boolean
  archClearance?: number
  archLane?: number
  hsBias?: number
  heBias?: number
  bidirFlipped?: boolean
}

export interface RoutedSegment extends SegmentInput {
  d: string
  arrow: string
  stem: string
  label: PillPlacement
}

export interface RoutedConnections {
  ports: Port[]
  segments: RoutedSegment[]
  hints: Map<string, EdgeRouteHint>
}

export interface ProxyEdgeSample {
  isStraight: boolean
  isArch: boolean
  archSide?: PortSide
  /** [P0, Q0.25, Q0.75, P3] 闭式四分位折线 */
  points: [Point, Point, Point, Point]
  bbox: Box
  blockedCards: number
}

type Cubic = readonly [Point, Point, Point, Point]

interface EdgeCurve {
  kind: 'straight' | 'cubic' | 'self'
  segments: readonly Cubic[]
  d: string
  defaultLabel: Point
}

interface PortEndpoints {
  ps: Point
  pe: Point
  us: Point
  ut: Point
  arrow: string
  stem: string
}

interface BuildEdgeCurveOptions {
  archLane?: number
  hsBias?: number
  heBias?: number
  groups?: readonly Rect[]
  sourceRect?: Rect
  targetRect?: Rect
}

interface InlineArchSpec {
  relation: RoutedRelation
  fromNodeId: string
  toNodeId: string
  sourceSide: PortSide
  targetSide: PortSide
  vertical: boolean
  self: boolean
  edgeIndex: number
  archClearance?: number
  archLane?: number
}

interface PillPlacementOptions {
  otherChords?: readonly (readonly [Point, Point, Point, Point])[]
  portBoxes?: readonly Box[]
  sourcePort?: Port
  targetPort?: Port
}

interface AxisSpan {
  m0: number
  m1: number
  c0: number
  c1: number
}

interface InlineArchMatch {
  blockedCards: number
  side?: PortSide
  clearance: number
  portLevel: number
  spanLo: number
  spanHi: number
}

function finite(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback
  if (Math.abs(value) < 1e-9) return 0
  return value
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (min > max) return min
  return Math.max(min, Math.min(max, value))
}

function sanitizePoint(p: Point): Point {
  return { x: finite(p.x), y: finite(p.y) }
}

function sideNormal(side: PortSide): Point {
  switch (side) {
    case 'left':
      return { x: -1, y: 0 }
    case 'right':
      return { x: 1, y: 0 }
    case 'top':
      return { x: 0, y: -1 }
    case 'bottom':
      return { x: 0, y: 1 }
  }
}

function isFacingSides(a: PortSide, b: PortSide): boolean {
  return (
    (a === 'left' && b === 'right') ||
    (a === 'right' && b === 'left') ||
    (a === 'top' && b === 'bottom') ||
    (a === 'bottom' && b === 'top')
  )
}

function chooseDefaultSides(
  a: Rect,
  b: Rect,
  self = false,
): { sourceSide: PortSide; targetSide: PortSide; vertical: boolean } {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2)
  const dy = b.y + b.height / 2 - (a.y + a.height / 2)
  const vertical = Math.abs(dy) > Math.abs(dx) * 0.55
  if (self) return { sourceSide: 'right', targetSide: 'right', vertical }
  return {
    sourceSide: vertical ? (dy >= 0 ? 'bottom' : 'top') : dx >= 0 ? 'right' : 'left',
    targetSide: vertical ? (dy >= 0 ? 'top' : 'bottom') : dx >= 0 ? 'left' : 'right',
    vertical,
  }
}

function axisSpan(r: Rect, horizontal: boolean): AxisSpan {
  return horizontal
    ? { m0: r.x, m1: r.x + r.width, c0: r.y, c1: r.y + r.height }
    : { m0: r.y, m1: r.y + r.height, c0: r.x, c1: r.x + r.width }
}

// 估算该卡片面对面端口的横截轴位置：左右侧沿用距顶基准，上下侧取中线。
function estimatedCross(r: Rect, horizontal: boolean): number {
  if (!horizontal) return r.x + r.width / 2
  const inset = Math.min(r.height / 4, PORT_INSET_Y)
  return r.y + clamp(SINGLE_SIDE_TOP_OFFSET, inset, r.height - inset)
}

function pointInRect(x: number, y: number, r: Rect): boolean {
  return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height
}

function findContainingGroup(rect: Rect, groups?: readonly Rect[]): Rect | undefined {
  if (!groups?.length) return undefined
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  return groups.find(g => pointInRect(cx, cy, g))
}

function overlapArea(a: Box, b: Box): number {
  const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)
  const oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)
  return ox > 0 && oy > 0 ? ox * oy : 0
}

// O(1) Liang-Barsky 线段与轴对齐包围盒相交检测（供胶囊避线与布局代理穿卡共用）。
function segmentHitsBox(a: Point, b: Point, box: Box): boolean {
  if (
    Math.max(a.x, b.x) < box.x0 ||
    Math.min(a.x, b.x) > box.x1 ||
    Math.max(a.y, b.y) < box.y0 ||
    Math.min(a.y, b.y) > box.y1
  ) {
    return false
  }
  let t0 = 0
  let t1 = 1
  const dx = b.x - a.x
  const dy = b.y - a.y
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }
  return (
    clip(-dx, a.x - box.x0) &&
    clip(dx, box.x1 - a.x) &&
    clip(-dy, a.y - box.y0) &&
    clip(dy, box.y1 - a.y) &&
    t0 <= t1
  )
}

/** 检测线段是否穿过向内缩进 inset 像素的卡片矩形（供布局代理评分共享）。 */
export function segmentHitsInsetRect(a: Point, b: Point, rect: Rect, inset = 4): boolean {
  const ix = rect.width > inset * 2 ? inset : 0
  const iy = rect.height > inset * 2 ? inset : 0
  return segmentHitsBox(a, b, {
    x0: rect.x + ix,
    y0: rect.y + iy,
    x1: rect.x + rect.width - ix,
    y1: rect.y + rect.height - iy,
  })
}

/** 严格相交检测（不含共端点与共线贴边，供布局代理交叉评分共享）。 */
export function segmentsProperlyCross(a: Point, b: Point, c: Point, d: Point): boolean {
  if (
    Math.max(a.x, b.x) < Math.min(c.x, d.x) ||
    Math.min(a.x, b.x) > Math.max(c.x, d.x) ||
    Math.max(a.y, b.y) < Math.min(c.y, d.y) ||
    Math.min(a.y, b.y) > Math.max(c.y, d.y)
  ) {
    return false
  }
  const d1 = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
  const d2 = (b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x)
  if (d1 * d2 >= -1e-6) return false
  const d3 = (d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x)
  const d4 = (d.x - c.x) * (b.y - c.y) - (d.y - c.y) * (b.x - c.x)
  return d3 * d4 < -1e-6
}

// 共享的直挡拱桥检测：被 createConnections 与 layout 代理评估共同调用，杜绝算法漂移。
function detectInlineArch(
  fromIdx: number,
  toIdx: number,
  sourceSide: PortSide,
  targetSide: PortSide,
  rects: readonly Rect[],
  count: number,
  options?: {
    dragging?: boolean
    prevHint?: EdgeRouteHint
    groups?: readonly Rect[]
  },
): InlineArchMatch | undefined {
  if (fromIdx === toIdx) return undefined
  const horizontal =
    (sourceSide === 'right' && targetSide === 'left') ||
    (sourceSide === 'left' && targetSide === 'right')
  const vertical =
    (sourceSide === 'bottom' && targetSide === 'top') ||
    (sourceSide === 'top' && targetSide === 'bottom')
  if (!horizontal && !vertical) return undefined

  const rectA = rects[fromIdx]
  const rectB = rects[toIdx]
  if (!rectA || !rectB) return undefined

  const a = axisSpan(rectA, horizontal)
  const b = axisSpan(rectB, horizontal)
  const crossOverlap = Math.min(a.c1, b.c1) - Math.max(a.c0, b.c0)
  const crossDiff = Math.abs((a.c0 + a.c1) / 2 - (b.c0 + b.c1) / 2)
  if (crossOverlap < 0 && crossDiff > 0.5 * Math.min(a.c1 - a.c0, b.c1 - b.c0)) return undefined

  const aFirst = a.m0 <= b.m0
  const lo = aFirst ? a.m1 : b.m1
  const hi = aFirst ? b.m0 : a.m0
  if (hi <= lo) return undefined

  const crossFirst = estimatedCross(aFirst ? rectA : rectB, horizontal)
  const crossSecond = estimatedCross(aFirst ? rectB : rectA, horizontal)
  const lineAt = (m: number) => crossFirst + ((crossSecond - crossFirst) * (clamp(m, lo, hi) - lo)) / (hi - lo)

  const dragging = Boolean(options?.dragging)
  const prev = options?.prevHint
  const relaxed = dragging && prev?.archActive === true
  const betweenC0: number[] = []
  const betweenC1: number[] = []
  let blockedCards = 0

  for (let k = 0; k < count; k++) {
    if (k === fromIdx || k === toIdx) continue
    const o = axisSpan(rects[k], horizontal)
    const center = (o.m0 + o.m1) / 2
    if (center <= lo || center >= hi) continue
    betweenC0.push(o.c0)
    betweenC1.push(o.c1)
    let depth = 0
    for (const m of [o.m0, center, o.m1]) {
      const y = lineAt(m)
      const d = Math.min(y - o.c0, o.c1 - y)
      if (d > depth) depth = d
    }
    const enter = Math.min(HEAD_ON_ENTER_DEPTH, 0.25 * (o.c1 - o.c0))
    if (depth >= (relaxed ? Math.min(HEAD_ON_EXIT_DEPTH, enter) : enter)) {
      blockedCards++
    }
  }
  if (blockedCards === 0) return undefined

  const corridorMin = Math.min(a.c0, b.c0)
  const corridorMax = Math.max(a.c1, b.c1)
  const spanLo = Math.min(a.m0, b.m0)
  const spanHi = Math.max(a.m1, b.m1)
  const outerLo = spanLo - OUTER_SPAN_MARGIN
  const outerHi = spanHi + OUTER_SPAN_MARGIN
  const sides: readonly PortSide[] = horizontal ? ['top', 'bottom'] : ['left', 'right']
  const groups = options?.groups
  const groupA = horizontal && groups?.length ? findContainingGroup(rectA, groups) : undefined
  const groupB = horizontal && groups?.length ? findContainingGroup(rectB, groups) : undefined

  let best: { side: PortSide; clearance: number; score: number; portLevel: number } | undefined
  for (const side of sides) {
    const low = side === 'top' || side === 'left'
    // 跨度感知外卡检测：仅检测主轴与拱桥外包跨度重叠的卡片，释放下方窄分组外侧净空同时严禁内部列/行向内绕行。
    let hasOuterCard = false
    for (let k = 0; k < count; k++) {
      if (k === fromIdx || k === toIdx) continue
      const o = axisSpan(rects[k], horizontal)
      if (o.m1 < outerLo || o.m0 > outerHi) continue
      const center = (o.c0 + o.c1) / 2
      if (low ? center < corridorMin : center > corridorMax) {
        hasOuterCard = true
        break
      }
    }
    if (hasOuterCard) continue

    const portLevel = low ? corridorMin : corridorMax
    let clearance = 0
    let protrudingCount = 0
    for (let i = 0; i < betweenC0.length; i++) {
      if (low ? betweenC0[i] < portLevel : betweenC1[i] > portLevel) {
        protrudingCount++
        const diff = low ? portLevel - betweenC0[i] : betweenC1[i] - portLevel
        if (diff > clearance) clearance = diff
      }
    }
    const hysteresis = dragging && prev?.archActive === true && prev.sourceSide !== side ? ARCH_HYSTERESIS : 0
    const topGroupPenalty =
      side === 'top' &&
      ((groupA && rectA.y - groupA.y <= TOP_ARCH_GROUP_PROXIMITY) ||
        (groupB && rectB.y - groupB.y <= TOP_ARCH_GROUP_PROXIMITY))
        ? TOP_ARCH_GROUP_PENALTY
        : 0
    const score = clearance + ARCH_NEIGHBOR_COST * protrudingCount + hysteresis + topGroupPenalty
    if (!best || score < best.score) best = { side, clearance, score, portLevel }
  }

  return {
    blockedCards,
    side: best?.side,
    clearance: best?.clearance ?? 0,
    portLevel: best?.portLevel ?? 0,
    spanLo,
    spanHi,
  }
}

function isStraightEligible(a: Point, b: Point, us: Point): Point | undefined {
  const abx = finite(b.x) - finite(a.x)
  const aby = finite(b.y) - finite(a.y)
  const length = Math.hypot(abx, aby)
  const along = abx * us.x + aby * us.y
  const across = Math.abs(abx * -us.y + aby * us.x)
  if (length > 1e-6 && along >= MIN_STRAIGHT_SPAN && across <= STRAIGHT_DEADZONE) {
    return { x: abx / length, y: aby / length }
  }
  return undefined
}

function computeFacingHandleBase(dParallel: number, dPerp: number): number {
  return dParallel >= MIN_STRAIGHT_SPAN
    ? clamp(dParallel * 0.42, 24, MAX_BEZIER_HANDLE)
    : clamp(32 + Math.sqrt(Math.abs(dParallel) * 18) + dPerp * 0.15, 42, 120)
}

function computeArchHandleBase(lPerp: number, archClearance?: number): number {
  const a0 = clamp(0.18 * lPerp + 26, 36, 92)
  return archClearance === undefined
    ? a0
    : Math.min(MAX_ARCH_HANDLE, Math.max(a0, (4 / 3) * (archClearance + 14)))
}

function evalCubicQuartiles(p0: Point, c1: Point, c2: Point, p3: Point): [Point, Point] {
  return [
    {
      x: (27 * p0.x + 27 * c1.x + 9 * c2.x + p3.x) / 64,
      y: (27 * p0.y + 27 * c1.y + 9 * c2.y + p3.y) / 64,
    },
    {
      x: (p0.x + 9 * c1.x + 27 * c2.x + 27 * p3.x) / 64,
      y: (p0.y + 9 * c1.y + 27 * c2.y + 27 * p3.y) / 64,
    },
  ]
}

/**
 * 供布局求解器评估候选落位的轻量闭式四分位代理边（与真实路由共享选边、直挡拱桥与拉直/控制臂公式）。
 */
export function evaluateProxyEdge(
  fromIdx: number,
  toIdx: number,
  rects: readonly Rect[],
  allCount = rects.length,
): ProxyEdgeSample {
  const rA = rects[fromIdx]
  const rB = rects[toIdx]
  let { sourceSide, targetSide } = chooseDefaultSides(rA, rB, false)

  const match = detectInlineArch(fromIdx, toIdx, sourceSide, targetSide, rects, allCount)
  const blockedCards = match?.blockedCards ?? 0
  let isArch = false
  let archSide: PortSide | undefined
  let archClearance = 0
  if (match?.side) {
    isArch = true
    archSide = match.side
    archClearance = match.clearance
    sourceSide = match.side
    targetSide = match.side
  }

  // 单端口锚点估算（同步 SINGLE_SIDE_TOP_OFFSET 与单端口安全投影对齐）。
  const axC = rA.x + rA.width / 2
  const bxC = rB.x + rB.width / 2
  let sx: number
  let sy: number
  let tx: number
  let ty: number
  if (!isArch) {
    if (sourceSide === 'left' || sourceSide === 'right') {
      sx = sourceSide === 'right' ? rA.x + rA.width : rA.x
      tx = targetSide === 'right' ? rB.x + rB.width : rB.x
      const insetA = Math.min(rA.height / 4, PORT_INSET_Y)
      const insetB = Math.min(rB.height / 4, PORT_INSET_Y)
      sy = rA.y + clamp(SINGLE_SIDE_TOP_OFFSET, insetA, rA.height - insetA)
      ty = rB.y + clamp(SINGLE_SIDE_TOP_OFFSET, insetB, rB.height - insetB)
      if (sy >= rB.y + insetB && sy <= rB.y + rB.height - insetB) ty = sy
      else if (ty >= rA.y + insetA && ty <= rA.y + rA.height - insetA) sy = ty
    } else {
      sy = sourceSide === 'bottom' ? rA.y + rA.height : rA.y
      ty = targetSide === 'bottom' ? rB.y + rB.height : rB.y
      const insetA = Math.min(rA.width / 4, PORT_INSET_X)
      const insetB = Math.min(rB.width / 4, PORT_INSET_X)
      sx = axC
      tx = bxC
      if (sx >= rB.x + insetB && sx <= rB.x + rB.width - insetB) tx = sx
      else if (tx >= rA.x + insetA && tx <= rA.x + rA.width - insetA) sx = tx
    }
  } else if (sourceSide === 'left' || sourceSide === 'right') {
    sx = sourceSide === 'right' ? rA.x + rA.width : rA.x
    tx = targetSide === 'right' ? rB.x + rB.width : rB.x
    const insetA = Math.min(rA.height / 4, PORT_INSET_Y)
    const insetB = Math.min(rB.height / 4, PORT_INSET_Y)
    sy = rA.y + clamp(SINGLE_SIDE_TOP_OFFSET, insetA, rA.height - insetA)
    ty = rB.y + clamp(SINGLE_SIDE_TOP_OFFSET, insetB, rB.height - insetB)
  } else {
    sy = sourceSide === 'bottom' ? rA.y + rA.height : rA.y
    ty = targetSide === 'bottom' ? rB.y + rB.height : rB.y
    sx = axC
    tx = bxC
  }

  const us = sideNormal(sourceSide)
  const ut = sideNormal(targetSide)
  const p0: Point = { x: sx, y: sy }
  let isStraight = false
  let p3: Point
  let q25: Point
  let q75: Point

  if (!isArch) {
    const straightDir = isStraightEligible(p0, { x: tx, y: ty }, us)
    if (straightDir) {
      isStraight = true
      p3 = { x: tx - straightDir.x * ARROW_RETRACT, y: ty - straightDir.y * ARROW_RETRACT }
      q25 = { x: p0.x + (p3.x - p0.x) * 0.25, y: p0.y + (p3.y - p0.y) * 0.25 }
      q75 = { x: p0.x + (p3.x - p0.x) * 0.75, y: p0.y + (p3.y - p0.y) * 0.75 }
    } else {
      p3 = { x: tx + ut.x * ARROW_RETRACT, y: ty + ut.y * ARROW_RETRACT }
      const dx = p3.x - p0.x
      const dy = p3.y - p0.y
      const dParallel = dx * us.x + dy * us.y
      const dPerp = Math.abs(dx * -us.y + dy * us.x)
      const h = computeFacingHandleBase(dParallel, dPerp)
      ;[q25, q75] = evalCubicQuartiles(
        p0,
        { x: p0.x + h * us.x, y: p0.y + h * us.y },
        { x: p3.x + h * ut.x, y: p3.y + h * ut.y },
        p3,
      )
    }
  } else {
    p3 = { x: tx + ut.x * ARROW_RETRACT, y: ty + ut.y * ARROW_RETRACT }
    const dx = p3.x - p0.x
    const dy = p3.y - p0.y
    const dOut = dx * us.x + dy * us.y
    const lPerp = Math.abs(dx * -us.y + dy * us.x)
    const baseH = computeArchHandleBase(lPerp, archClearance)
    const hs = baseH + Math.max(0, dOut)
    const he = baseH + Math.max(0, -dOut)
    ;[q25, q75] = evalCubicQuartiles(
      p0,
      { x: p0.x + hs * us.x, y: p0.y + hs * us.y },
      { x: p3.x + he * ut.x, y: p3.y + he * ut.y },
      p3,
    )
  }

  const points: [Point, Point, Point, Point] = [p0, q25, q75, p3]
  const bbox: Box = {
    x0: Math.min(p0.x, q25.x, q75.x, p3.x),
    y0: Math.min(p0.y, q25.y, q75.y, p3.y),
    x1: Math.max(p0.x, q25.x, q75.x, p3.x),
    y1: Math.max(p0.y, q25.y, q75.y, p3.y),
  }

  return { isStraight, isArch, archSide, points, bbox, blockedCards }
}

// 默认沿目标端口外法线对接输入圆外沿；直线模式沿 straightDir 顺线对接，箭头、短接段与线条共线。
function computePortEndpoints(a: Port, b: Port, straightDir?: Point): PortEndpoints {
  const us = sideNormal(a.side)
  const ut = straightDir ? { x: finite(-straightDir.x), y: finite(-straightDir.y) } : sideNormal(b.side)
  const ps = sanitizePoint(a)
  const ex = finite(finite(b.x) + ut.x * INPUT_PORT_OUTER_RADIUS)
  const ey = finite(finite(b.y) + ut.y * INPUT_PORT_OUTER_RADIUS)
  const bx = finite(ex + ut.x * ARROW_LENGTH)
  const by = finite(ey + ut.y * ARROW_LENGTH)
  const pe = { x: finite(bx + ut.x * STEM_LENGTH), y: finite(by + ut.y * STEM_LENGTH) }
  const arrow = `M${ex} ${ey} L${finite(bx - ut.y * ARROW_HALF_WIDTH)} ${finite(by + ut.x * ARROW_HALF_WIDTH)} L${finite(bx + ut.y * ARROW_HALF_WIDTH)} ${finite(by - ut.x * ARROW_HALF_WIDTH)} Z`
  const stem = `M${pe.x} ${pe.y} L${bx} ${by}`
  return { ps, pe, us, ut, arrow, stem }
}

function evalCubicPoint([p0, p1, p2, p3]: Cubic, t: number): Point {
  const u = 1 - t
  return {
    x: finite(u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x),
    y: finite(u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y),
  }
}

// 直线、单段曲线与自环共用的 O(1) 求值；t 按段数均分。
function evalCurvePoint(curve: Pick<EdgeCurve, 'segments'>, t: number): Point {
  const n = curve.segments.length
  if (!n) return { x: 0, y: 0 }
  const scaled = clamp(finite(t), 0, 1) * n
  const index = Math.min(n - 1, Math.floor(scaled))
  return evalCubicPoint(curve.segments[index], scaled - index)
}

function formatCubics(segments: readonly Cubic[]): string {
  const first = segments[0][0]
  let out = `M${finite(first.x)} ${finite(first.y)}`
  for (const [, p1, p2, p3] of segments) {
    out += ` C${finite(p1.x)} ${finite(p1.y)} ${finite(p2.x)} ${finite(p2.y)} ${finite(p3.x)} ${finite(p3.y)}`
  }
  return out
}

function lerp(a: Point, b: Point, t: number): Point {
  return { x: finite(a.x + (b.x - a.x) * t), y: finite(a.y + (b.y - a.y) * t) }
}

function straightCurve(ps: Point, pe: Point): EdgeCurve {
  const segment: Cubic = [ps, lerp(ps, pe, 1 / 3), lerp(ps, pe, 2 / 3), pe]
  return { kind: 'straight', segments: [segment], d: `M${ps.x} ${ps.y} L${pe.x} ${pe.y}`, defaultLabel: lerp(ps, pe, 0.5) }
}

function selfCurve(ps: Point, pe: Point, us: Point, ut: Point): EdgeCurve {
  const perp = { x: -us.y, y: us.x }
  const dPerp = (pe.x - ps.x) * perp.x + (pe.y - ps.y) * perp.y
  const sign = dPerp >= 0 ? 1 : -1
  const loopOut = Math.max(46, Math.abs(dPerp) * 0.9 + 34)
  const archHalfH = Math.max(26, Math.abs(dPerp) * 0.5 + 18)
  const outS = ps.x * us.x + ps.y * us.y
  const outE = pe.x * us.x + pe.y * us.y
  const baseOut = Math.max(outS, outE)
  const midPerp = (ps.x * perp.x + ps.y * perp.y + (pe.x * perp.x + pe.y * perp.y)) / 2
  const apex: Point = {
    x: finite((baseOut + loopOut) * us.x + midPerp * perp.x),
    y: finite((baseOut + loopOut) * us.y + midPerp * perp.y),
  }
  const hs = Math.max(24, (baseOut + loopOut - outS) * 0.85)
  const he = Math.max(24, (baseOut + loopOut - outE) * 0.85)
  const first: Cubic = [
    ps,
    { x: finite(ps.x + hs * us.x), y: finite(ps.y + hs * us.y) },
    { x: finite(apex.x - sign * archHalfH * perp.x), y: finite(apex.y - sign * archHalfH * perp.y) },
    apex,
  ]
  const second: Cubic = [
    apex,
    { x: finite(apex.x + sign * archHalfH * perp.x), y: finite(apex.y + sign * archHalfH * perp.y) },
    { x: finite(pe.x + he * ut.x), y: finite(pe.y + he * ut.y) },
    pe,
  ]
  const segments: readonly Cubic[] = [first, second]
  return { kind: 'self', segments, d: formatCubics(segments), defaultLabel: apex }
}

// 对 top/left 外拱桥反解最大允许 baseH，并用三次贝塞尔真实极值精校，确保整条曲线严格不越过安全护栏 ceil。
function clampArchBaseH(pS: number, pE: number, baseH: number, ceil: number): number {
  const minP = Math.min(pS, pE)
  let hMax = Math.max(18, (pS + pE + 6 * minP - 8 * ceil) / 6)
  if (baseH < hMax) hMax = baseH
  for (let iter = 0; iter < 3; iter++) {
    const c = minP - hMax
    const a1 = pS - c
    const b1 = pE - c
    const denom = Math.sqrt(Math.max(0, a1)) + Math.sqrt(Math.max(0, b1))
    const exactMin = denom > 1e-9 ? c + (a1 * b1) / (denom * denom) : minP
    if (exactMin >= ceil || hMax <= 18) break
    hMax = Math.max(18, hMax - (ceil - exactMin) * 1.4)
  }
  return Math.min(baseH, hMax)
}

function resolveTopArchCeil(a: Port, b: Port, ps: Point, pe: Point, options: BuildEdgeCurveOptions): number | undefined {
  const minY = Math.min(ps.y, pe.y)
  const groups = options.groups
  if (groups?.length) {
    let matchedTop: number | undefined
    const check = (rect?: Rect, fallback?: Point) => {
      const g = rect
        ? findContainingGroup(rect, groups)
        : fallback
          ? groups.find(item => pointInRect(fallback.x, fallback.y + 1, item))
          : undefined
      if (g && g.y < minY) {
        matchedTop = matchedTop === undefined ? g.y : Math.max(matchedTop, g.y)
      }
    }
    check(options.sourceRect, a)
    check(options.targetRect, b)
    if (matchedTop !== undefined) return matchedTop + TOP_ARCH_TITLE_CLEARANCE
  }
  return minY > CANVAS_TOP_ARCH_MARGIN ? CANVAS_TOP_ARCH_MARGIN : undefined
}

function resolveLeftArchCeil(ps: Point, pe: Point, options: BuildEdgeCurveOptions): number | undefined {
  const minX = Math.min(ps.x, pe.x)
  const spanY0 = Math.min(
    ps.y,
    pe.y,
    options.sourceRect?.y ?? ps.y,
    options.targetRect?.y ?? pe.y,
  )
  const spanY1 = Math.max(
    ps.y,
    pe.y,
    options.sourceRect ? options.sourceRect.y + options.sourceRect.height : ps.y,
    options.targetRect ? options.targetRect.y + options.targetRect.height : pe.y,
  )
  let adjLeftRight = -Infinity
  if (options.groups?.length) {
    for (const g of options.groups) {
      const right = g.x + g.width
      if (right <= minX && g.y <= spanY1 + 20 && g.y + g.height >= spanY0 - 20) {
        if (right > adjLeftRight) adjLeftRight = right
      }
    }
  }
  if (adjLeftRight > -Infinity) return Math.max(CANVAS_LEFT_ARCH_MARGIN, adjLeftRight + 6)
  return minX > CANVAS_LEFT_ARCH_MARGIN ? CANVAS_LEFT_ARCH_MARGIN : undefined
}

// 非自环严格至多一段：面对面小错位拉直，其余为首末锁定端口外法线的限幅三次贝塞尔。
function buildEdgeCurve(
  a: Port,
  b: Port,
  self = false,
  archClearance?: number,
  options?: BuildEdgeCurveOptions,
): { curve: EdgeCurve; straightDir?: Point } {
  const base = computePortEndpoints(a, b)
  const { ps, pe, us, ut } = base
  if (self) return { curve: selfCurve(ps, pe, us, ut) }

  const dotN = us.x * ut.x + us.y * ut.y
  if (dotN < -0.5) {
    const straightDir = isStraightEligible(a, b, us)
    if (straightDir) {
      const line = computePortEndpoints(a, b, straightDir)
      return { curve: straightCurve(line.ps, line.pe), straightDir }
    }
  }

  const dx = pe.x - ps.x
  const dy = pe.y - ps.y
  const perp = { x: -us.y, y: us.x }
  let hs: number
  let he: number
  if (dotN < -0.5) {
    const dParallel = dx * us.x + dy * us.y
    const dPerp = Math.abs(dx * perp.x + dy * perp.y)
    const hBase = computeFacingHandleBase(dParallel, dPerp)
    const hsBias = options?.hsBias ?? 0
    const heBias = options?.heBias ?? 0
    hs = hsBias !== 0 ? clamp(hBase + hsBias, 18, MAX_BEZIER_HANDLE) : hBase
    he = heBias !== 0 ? clamp(hBase + heBias, 18, MAX_BEZIER_HANDLE) : hBase
  } else if (dotN > 0.5) {
    const dOut = dx * us.x + dy * us.y
    const lPerp = Math.abs(dx * perp.x + dy * perp.y)
    let baseH = computeArchHandleBase(lPerp, archClearance)
    if (options?.archLane && options.archLane > 0) {
      baseH = Math.min(MAX_ARCH_LANE_HANDLE, baseH + options.archLane * ARCH_LANE_STEP)
    }
    if (options) {
      if (a.side === 'top' && b.side === 'top') {
        const yCeil = resolveTopArchCeil(a, b, ps, pe, options)
        if (yCeil !== undefined) baseH = clampArchBaseH(ps.y, pe.y, baseH, yCeil)
      } else if (a.side === 'left' && b.side === 'left') {
        const xCeil = resolveLeftArchCeil(ps, pe, options)
        if (xCeil !== undefined) baseH = clampArchBaseH(ps.x, pe.x, baseH, xCeil)
      }
    }
    hs = baseH + Math.max(0, dOut)
    he = baseH + Math.max(0, -dOut)
  } else {
    const length = Math.hypot(dx, dy)
    const pS = Math.max(0, dx * us.x + dy * us.y)
    const pT = Math.max(0, -(dx * ut.x + dy * ut.y))
    hs = clamp(Math.max(0.55 * pS, 0.25 * length), 22, MAX_BEZIER_HANDLE)
    he = clamp(Math.max(0.55 * pT, 0.25 * length), 22, MAX_BEZIER_HANDLE)
  }
  const segment: Cubic = [
    ps,
    { x: finite(ps.x + hs * us.x), y: finite(ps.y + hs * us.y) },
    { x: finite(pe.x + he * ut.x), y: finite(pe.y + he * ut.y) },
    pe,
  ]
  return {
    curve: { kind: 'cubic', segments: [segment], d: formatCubics([segment]), defaultLabel: evalCubicPoint(segment, 0.5) },
  }
}

// 仅在同排/同列面对面直连被中间卡正面深度直挡时换为同侧拱桥；跨度感知外卡、顶栏让道并分配彩虹轨道 archLane。
function selectInlineBlockedSides(
  specs: InlineArchSpec[],
  nodes: Record<string, Rect>,
  options?: RoutingOptions,
): void {
  const dragging = Boolean(options?.dragging)
  const hints = options?.hints
  const groups = options?.groups
  const nodeKeys = Object.keys(nodes)
  const rectList = nodeKeys.map(k => nodes[k])
  const indexById = new Map<string, number>()
  for (let i = 0; i < nodeKeys.length; i++) indexById.set(nodeKeys[i], i)

  const activeArches: {
    spec: InlineArchSpec
    side: PortSide
    spanLo: number
    spanHi: number
    portLevel: number
  }[] = []

  for (const spec of specs) {
    if (spec.self) continue
    const fromIdx = indexById.get(spec.fromNodeId)
    const toIdx = indexById.get(spec.toNodeId)
    if (fromIdx === undefined || toIdx === undefined) continue
    const match = detectInlineArch(fromIdx, toIdx, spec.sourceSide, spec.targetSide, rectList, rectList.length, {
      dragging,
      prevHint: hints?.get(spec.relation.id),
      groups,
    })
    if (!match?.side) continue
    spec.sourceSide = match.side
    spec.targetSide = match.side
    spec.archClearance = match.clearance
    activeArches.push({
      spec,
      side: match.side,
      spanLo: match.spanLo,
      spanHi: match.spanHi,
      portLevel: match.portLevel,
    })
  }

  // 对活跃拱桥按同侧跨度升序贪心区间着色，分配彩虹通道 archLane（短拱在内、长拱在外）。
  const bySide = new Map<PortSide, typeof activeArches>()
  for (const item of activeArches) {
    const list = bySide.get(item.side)
    if (list) list.push(item)
    else bySide.set(item.side, [item])
  }
  for (const list of bySide.values()) {
    list.sort(
      (a, b) =>
        a.spanHi - a.spanLo - (b.spanHi - b.spanLo) ||
        a.spanLo - b.spanLo ||
        (a.spec.relation.id < b.spec.relation.id ? -1 : a.spec.relation.id > b.spec.relation.id ? 1 : 0),
    )
    const lanes: { spanLo: number; spanHi: number; portLevel: number }[][] = []
    for (const item of list) {
      let lane = 0
      while (lane < lanes.length) {
        const conflict = lanes[lane].some(
          other =>
            Math.abs(other.portLevel - item.portLevel) <= ARCH_RAIL_PROXIMITY &&
            item.spanLo < other.spanHi + ARCH_LANE_SPAN_MARGIN &&
            other.spanLo < item.spanHi + ARCH_LANE_SPAN_MARGIN,
        )
        if (!conflict) break
        lane++
      }
      if (lane === lanes.length) lanes.push([])
      lanes[lane].push({ spanLo: item.spanLo, spanHi: item.spanHi, portLevel: item.portLevel })
      item.spec.archLane = lane
    }
  }
}

// 沿线 9 点（含短边特化候选）分级避让卡片、已放胶囊、端口/箭头与其他连线。
function pickPillAnchor(
  curve: Pick<EdgeCurve, 'segments' | 'defaultLabel'>,
  labelText: string | undefined,
  rects: readonly Rect[],
  placedPills: Box[],
  options: PillPlacementOptions,
): PillPlacement {
  const text = labelText?.trim()
  if (!text || !curve.segments.length) return sanitizePoint(curve.defaultLabel)
  const visualText = inlineVisualText(text) || text
  let estWidth = 0
  for (const ch of visualText) estWidth += (ch.codePointAt(0) ?? 0) > 0xff ? 11 : 6.5
  const cards: Box[] = rects.map(r => ({
    x0: r.x - PILL_CARD_MARGIN,
    y0: r.y - PILL_CARD_MARGIN,
    x1: r.x + r.width + PILL_CARD_MARGIN,
    y1: r.y + r.height + PILL_CARD_MARGIN,
  }))
  const halfH = PILL_HEIGHT / 2

  const sp = options.sourcePort ?? curve.segments[0][0]
  const tp = options.targetPort ?? curve.segments[curve.segments.length - 1][3]
  const facingHoriz =
    options.sourcePort && options.targetPort
      ? (options.sourcePort.side === 'right' && options.targetPort.side === 'left') ||
        (options.sourcePort.side === 'left' && options.targetPort.side === 'right')
      : true
  const facingVert =
    options.sourcePort && options.targetPort
      ? (options.sourcePort.side === 'bottom' && options.targetPort.side === 'top') ||
        (options.sourcePort.side === 'top' && options.targetPort.side === 'bottom')
      : true
  const spanX = Math.abs(tp.x - sp.x)
  const spanY = Math.abs(tp.y - sp.y)
  const isShortHoriz = facingHoriz && spanX >= SHORT_HORIZ_MIN_SPAN && spanX < SHORT_HORIZ_MAX_SPAN && spanY < 20
  const shortHorizReserve = (INPUT_PORT_OUTER_RADIUS + ARROW_LENGTH + 1) * 2
  const isTightHoriz =
    !isShortHoriz &&
    facingHoriz &&
    spanX >= SHORT_HORIZ_MIN_SPAN &&
    spanY < 20 &&
    spanX - shortHorizReserve < PILL_MAX_WIDTH &&
    estWidth + 18 > spanX - shortHorizReserve
  const isShortVert = facingVert && spanY > 0 && spanY < SHORT_VERT_MAX_SPAN && spanX < 20

  const maxWidth =
    isShortHoriz || isTightHoriz ? clamp(spanX - shortHorizReserve, 54, PILL_MAX_WIDTH) : undefined
  const pillW = Math.min(clamp(estWidth + 18, 36, PILL_MAX_WIDTH), maxWidth ?? PILL_MAX_WIDTH)
  const halfW = pillW / 2
  const boxAt = (p: Point): Box => ({ x0: p.x - halfW, y0: p.y - halfH, x1: p.x + halfW, y1: p.y + halfH })

  const candidates: Point[] = []
  if (isShortHoriz || isTightHoriz) {
    candidates.push({ x: finite((sp.x + tp.x) / 2), y: finite((sp.y + tp.y) / 2) })
  }
  for (const t of PILL_CANDIDATE_T) {
    candidates.push(evalCurvePoint(curve, t))
  }
  if (isShortVert) {
    const shaftX = finite((sp.x + tp.x) / 2)
    const gapMidY = finite((sp.y + tp.y) / 2)
    candidates.push({ x: finite(shaftX + halfW + SIDE_SADDLE_GAP), y: gapMidY })
    candidates.push({ x: finite(shaftX - halfW - SIDE_SADDLE_GAP), y: gapMidY })
  }

  const otherChords = options.otherChords
  const portBoxes = options.portBoxes
  let best:
    | { point: Point; box: Box; cardArea: number; conflictScore: number; conflictArea: number; rank: number }
    | undefined

  for (let rank = 0; rank < candidates.length; rank++) {
    const point = candidates[rank]
    const box = boxAt(point)
    let cardArea = 0
    for (const card of cards) cardArea += overlapArea(box, card)

    let placedHits = 0
    let placedArea = 0
    for (const placed of placedPills) {
      const a = overlapArea(box, placed)
      if (a > 0) {
        placedHits++
        placedArea += a
      }
    }

    let portHits = 0
    let portArea = 0
    if (portBoxes) {
      for (const pb of portBoxes) {
        const a = overlapArea(box, pb)
        if (a > 0) {
          portHits++
          portArea += a
        }
      }
    }

    let chordHits = 0
    if (otherChords) {
      for (const chord of otherChords) {
        if (
          segmentHitsBox(chord[0], chord[1], box) ||
          segmentHitsBox(chord[1], chord[2], box) ||
          segmentHitsBox(chord[2], chord[3], box)
        ) {
          chordHits++
        }
      }
    }

    const conflictScore = 4 * placedHits + 3 * portHits + 2 * chordHits
    const conflictArea = 4 * placedArea + 3 * portArea
    const better =
      !best ||
      cardArea < best.cardArea - 1e-6 ||
      (Math.abs(cardArea - best.cardArea) <= 1e-6 &&
        (conflictScore < best.conflictScore ||
          (conflictScore === best.conflictScore &&
            (conflictArea < best.conflictArea - 1e-6 ||
              (Math.abs(conflictArea - best.conflictArea) <= 1e-6 && rank < best.rank)))))
    if (better) {
      best = { point, box, cardArea, conflictScore, conflictArea, rank }
      if (cardArea === 0 && conflictScore === 0) break
    }
  }

  const chosen = best ?? { point: evalCurvePoint(curve, 0.5), box: boxAt(evalCurvePoint(curve, 0.5)) }
  placedPills.push(chosen.box)
  const out = sanitizePoint(chosen.point)
  return maxWidth !== undefined ? { x: out.x, y: out.y, maxWidth } : out
}

function buildPortBoxes(source: Port, target: Port, ut: Point): [Box, Box] {
  const outBox: Box = {
    x0: source.x - PILL_PORT_MARGIN,
    y0: source.y - PILL_PORT_MARGIN,
    x1: source.x + PILL_PORT_MARGIN,
    y1: source.y + PILL_PORT_MARGIN,
  }
  const ex = target.x + ut.x * INPUT_PORT_OUTER_RADIUS
  const ey = target.y + ut.y * INPUT_PORT_OUTER_RADIUS
  const bx = ex + ut.x * ARROW_LENGTH
  const by = ey + ut.y * ARROW_LENGTH
  const c1x = bx - ut.y * ARROW_HALF_WIDTH
  const c1y = by + ut.x * ARROW_HALF_WIDTH
  const c2x = bx + ut.y * ARROW_HALF_WIDTH
  const c2y = by - ut.x * ARROW_HALF_WIDTH
  const inBox: Box = {
    x0: Math.min(target.x - INPUT_PORT_OUTER_RADIUS, ex, c1x, c2x) - PILL_PORT_MARGIN,
    y0: Math.min(target.y - INPUT_PORT_OUTER_RADIUS, ey, c1y, c2y) - PILL_PORT_MARGIN,
    x1: Math.max(target.x + INPUT_PORT_OUTER_RADIUS, ex, c1x, c2x) + PILL_PORT_MARGIN,
    y1: Math.max(target.y + INPUT_PORT_OUTER_RADIUS, ey, c1y, c2y) + PILL_PORT_MARGIN,
  }
  return [outBox, inBox]
}

// 两趟 O(E) 批量路由：第一趟生成全图曲线、3 段闭式弦与全端口/箭头保护盒；第二趟做四维胶囊防遮盖与短边特化定位。
export function routeSegments(
  segments: readonly SegmentInput[],
  nodes?: Record<string, Rect>,
  options?: RoutingOptions,
): { segments: RoutedSegment[]; hints: Map<string, EdgeRouteHint> } {
  const hints = new Map<string, EdgeRouteHint>()
  const rects = nodes ? Object.values(nodes) : []
  const placed: Box[] = []

  const firstPass = segments.map(segment => {
    const { curve, straightDir } = buildEdgeCurve(segment.source, segment.target, segment.self, segment.archClearance, {
      archLane: segment.archLane,
      hsBias: segment.hsBias,
      heBias: segment.heBias,
      groups: options?.groups,
      sourceRect: nodes?.[segment.relation.fromNodeId],
      targetRect: nodes?.[segment.relation.toNodeId],
    })
    const endpoints = computePortEndpoints(segment.source, segment.target, straightDir)
    hints.set(segment.relation.id, {
      sourceSide: segment.source.side,
      targetSide: segment.target.side,
      ...(segment.archClearance !== undefined ? { archActive: true } : {}),
      ...(segment.bidirFlipped ? { bidirFlipped: true } : {}),
    })
    const chord = [
      evalCurvePoint(curve, 0),
      evalCurvePoint(curve, 1 / 3),
      evalCurvePoint(curve, 2 / 3),
      evalCurvePoint(curve, 1),
    ] as const
    const portBoxes = buildPortBoxes(segment.source, segment.target, endpoints.ut)
    return { segment, curve, endpoints, chord, portBoxes }
  })

  const allPortBoxes: Box[] = []
  for (const item of firstPass) {
    allPortBoxes.push(item.portBoxes[0], item.portBoxes[1])
  }

  const routed: RoutedSegment[] = firstPass.map((item, idx) => {
    const { segment, curve, endpoints } = item
    let label: PillPlacement
    if (!segment.relation.label?.trim()) {
      label = curve.defaultLabel
    } else {
      const otherChords: (readonly [Point, Point, Point, Point])[] = []
      for (let j = 0; j < firstPass.length; j++) {
        if (j !== idx) otherChords.push(firstPass[j].chord)
      }
      label = pickPillAnchor(curve, segment.relation.label, rects, placed, {
        otherChords,
        portBoxes: allPortBoxes,
        sourcePort: segment.source,
        targetPort: segment.target,
      })
    }
    return {
      ...segment,
      d: curve.d,
      arrow: endpoints.arrow,
      stem: endpoints.stem,
      label,
    }
  })

  if (options?.outHints) {
    options.outHints.clear()
    for (const [k, v] of hints) options.outHints.set(k, v)
  }
  return { segments: routed, hints }
}

// 先按边分配端口（仅正面直挡时允许同侧拱桥换边），再分散同侧端口（含双向斜率配对与拱桥 LIFO 排序），最后批量路由曲线。
export function createConnections(
  nodes: Record<string, Rect>,
  edges: readonly RoutedRelation[],
  order?: readonly Port[],
  options?: RoutingOptions,
): RoutedConnections {
  const plan = new Map(order?.map((port, index) => [`${port.edgeIndex}:${port.role}`, { side: port.side, index }]))
  const specs: InlineArchSpec[] = []
  edges.forEach((relation, index) => {
    const a = nodes[relation.fromNodeId]
    const b = nodes[relation.toNodeId]
    if (!a || !b) return
    const self = relation.fromNodeId === relation.toNodeId
    const { sourceSide: defaultSource, targetSide: defaultTarget, vertical } = chooseDefaultSides(a, b, self)
    specs.push({
      relation,
      fromNodeId: relation.fromNodeId,
      toNodeId: relation.toNodeId,
      sourceSide: plan.get(`${index}:out`)?.side ?? defaultSource,
      targetSide: plan.get(`${index}:in`)?.side ?? defaultTarget,
      vertical,
      self,
      edgeIndex: index,
    })
  })

  if (!order) {
    selectInlineBlockedSides(specs, nodes, options)
  }

  const groups = new Map<string, Port[]>()
  const register = (nodeId: string, side: PortSide, other: string, edgeIndex: number, role: Port['role']) => {
    const key = `${nodeId}:${side}`
    const port: Port = { nodeId, side, other, edgeIndex, role, x: 0, y: 0 }
    const group = groups.get(key)
    if (group) group.push(port)
    else groups.set(key, [port])
    return port
  }

  const segments: SegmentInput[] = specs.map(spec => ({
    relation: spec.relation,
    source: register(spec.fromNodeId, spec.sourceSide, spec.toNodeId, spec.edgeIndex, 'out'),
    target: register(spec.toNodeId, spec.targetSide, spec.fromNodeId, spec.edgeIndex, 'in'),
    vertical: spec.vertical,
    self: spec.self,
    ...(spec.archClearance !== undefined ? { archClearance: spec.archClearance } : {}),
    ...(spec.archLane !== undefined ? { archLane: spec.archLane } : {}),
  }))

  // 1) 斜率感知双向端口配对（FR-005）：对面对面双向边按跨轴偏移与拖拽滞回分配确定性 bidirRank，消除 15px 退缩引发的中段双交叉。
  const bidirPortRank = new Map<Port, { pairKey: string; rank: number }>()
  if (!order) {
    const dragging = Boolean(options?.dragging)
    const hints = options?.hints
    const pairBuckets = new Map<string, { axis: 'h' | 'v'; list: SegmentInput[] }>()
    for (const seg of segments) {
      if (seg.self || !isFacingSides(seg.source.side, seg.target.side)) continue
      const horiz = seg.source.side === 'left' || seg.source.side === 'right'
      const axis: 'h' | 'v' = horiz ? 'h' : 'v'
      const u = seg.relation.fromNodeId
      const v = seg.relation.toNodeId
      const pairKey = u < v ? `${u}\0${v}\0${axis}` : `${v}\0${u}\0${axis}`
      const bucket = pairBuckets.get(pairKey)
      if (bucket) bucket.list.push(seg)
      else pairBuckets.set(pairKey, { axis, list: [seg] })
    }
    for (const [pairKey, { axis, list }] of pairBuckets) {
      if (list.length < 2) continue
      const u = list[0].relation.fromNodeId
      const v = list[0].relation.toNodeId
      const ru = nodes[u]
      const rv = nodes[v]
      if (!ru || !rv) continue
      const uCenter = axis === 'h' ? ru.x + ru.width / 2 : ru.y + ru.height / 2
      const vCenter = axis === 'h' ? rv.x + rv.width / 2 : rv.y + rv.height / 2
      const firstId = uCenter <= vCenter ? u : v
      const secondId = firstId === u ? v : u
      const fwd = list.filter(s => s.relation.fromNodeId === firstId && s.relation.toNodeId === secondId)
      const rev = list.filter(s => s.relation.fromNodeId === secondId && s.relation.toNodeId === firstId)
      if (!fwd.length || !rev.length) continue

      const rFirst = nodes[firstId]
      const rSecond = nodes[secondId]
      const delta =
        axis === 'h'
          ? rSecond.y + rSecond.height / 2 - (rFirst.y + rFirst.height / 2)
          : rSecond.x + rSecond.width / 2 - (rFirst.x + rFirst.width / 2)

      // 判定默认 tie 序谁在前，确保跨临界平滑拖拽全程至多翻转 1 次并保留 [12, 24] 滞回带。
      const minFwdId = fwd.reduce((m, s) => (s.relation.id < m ? s.relation.id : m), fwd[0].relation.id)
      const minRevId = rev.reduce((m, s) => (s.relation.id < m ? s.relation.id : m), rev[0].relation.id)
      const tiePutsRevFirst = minRevId < minFwdId
      const flipSign = tiePutsRevFirst ? -1 : 1
      const signedDelta = delta * flipSign
      const prevFlipped = list.some(s => hints?.get(s.relation.id)?.bidirFlipped === true)

      const flipped =
        dragging && prevFlipped ? signedDelta >= BIDIR_SLOPE_EXIT : signedDelta >= BIDIR_SLOPE_ENTER
      const revFirst = flipped ? !tiePutsRevFirst : tiePutsRevFirst
      const enforce = flipped || Math.abs(delta) >= BIDIR_SLOPE_ENTER
      if (flipped) {
        for (const s of list) s.bidirFlipped = true
      }
      if (enforce) {
        const revRank = revFirst ? 0 : 1
        const fwdRank = revFirst ? 1 : 0
        for (const s of rev) {
          bidirPortRank.set(s.source, { pairKey, rank: revRank })
          bidirPortRank.set(s.target, { pairKey, rank: revRank })
        }
        for (const s of fwd) {
          bidirPortRank.set(s.source, { pairKey, rank: fwdRank })
          bidirPortRank.set(s.target, { pairKey, rank: fwdRank })
        }
      }
    }
  }

  // 2) 记录活跃拱桥端口，用于 LIFO 嵌套反号投影排序（长拱外端口、短拱内端口）。
  const archPortInfo = new Map<Port, { archLane: number }>()
  for (const segment of segments) {
    if (segment.archClearance !== undefined) {
      const info = { archLane: segment.archLane ?? 0 }
      archPortInfo.set(segment.source, info)
      archPortInfo.set(segment.target, info)
    }
  }

  const opposite = new Map<Port, Port>()
  for (const segment of segments) {
    opposite.set(segment.source, segment.target)
    opposite.set(segment.target, segment.source)
  }
  const axis = (port: Port, point: Point) => (port.side === 'left' || port.side === 'right' ? point.y : point.x)
  const projectedOrder = (port: Port, point: Point) => {
    const node = nodes[port.nodeId]
    const center =
      port.side === 'left' || port.side === 'right' ? node.y + node.height / 2 : node.x + node.width / 2
    const arch = archPortInfo.get(port)
    if (arch) {
      const offset = axis(port, point) - center
      const dir = offset === 0 ? 0 : Math.sign(offset)
      return -offset / 24 - dir * arch.archLane * 1e-3
    }
    const distance =
      port.side === 'left'
        ? node.x - point.x
        : port.side === 'right'
          ? point.x - node.x - node.width
          : port.side === 'top'
            ? node.y - point.y
            : point.y - node.y - node.height
    // 将对端方向投到同一侧外的参考平面，消除远近不同导致的上下/左右错序。
    return (axis(port, point) - center) / Math.max(24, distance)
  }
  const tie = (a: Port, b: Port) =>
    edges[a.edgeIndex].id < edges[b.edgeIndex].id
      ? -1
      : edges[a.edgeIndex].id > edges[b.edgeIndex].id
        ? 1
        : a.role === b.role
          ? 0
          : a.role === 'out'
            ? -1
            : 1
  const comparePortPair = (a: Port, b: Port, pa: Point, pb: Point) => {
    const ra = bidirPortRank.get(a)
    const rb = bidirPortRank.get(b)
    if (ra && rb && ra.pairKey === rb.pairKey && ra.rank !== rb.rank) {
      return ra.rank - rb.rank
    }
    const diff = projectedOrder(a, pa) - projectedOrder(b, pb)
    if (Math.abs(diff) > 1e-6) return diff
    return tie(a, b)
  }
  const place = (group: Port[]) => {
    const side = group[0].side
    const verticalSide = side === 'left' || side === 'right'
    const node = nodes[group[0].nodeId]
    const length = verticalSide ? node.height : node.width
    const inset = Math.min(length / 4, verticalSide ? 14 : 20)
    const preferredStep = verticalSide ? 17 : 24
    const step = group.length > 1 ? Math.min(preferredStep, Math.max(0, length - 2 * inset) / (group.length - 1)) : 0
    // 左右侧单端口默认取距顶固定基准，使高矮不一的同排串联卡片落在同一水平主干线。
    const singleInset = Math.min(length / 4, PORT_INSET_Y)
    const start =
      verticalSide && group.length === 1
        ? Math.min(Math.max(SINGLE_SIDE_TOP_OFFSET, singleInset), length - singleInset)
        : length / 2 - (step * (group.length - 1)) / 2
    group.forEach((port, index) => {
      const point = start + step * index
      port.x = node.x + (side === 'left' ? 0 : side === 'right' ? node.width : point)
      port.y = node.y + (side === 'top' ? 0 : side === 'bottom' ? node.height : point)
    })
  }

  // 面对面连线中的单端口沿自由轴投影到对端坐标；越出安全区时保持默认位置，不吸入卡片角落。
  const alignSinglePorts = () => {
    const safe = (port: Port, value: number) => {
      const node = nodes[port.nodeId]
      const horizontal = port.side === 'left' || port.side === 'right'
      const min = horizontal ? node.y : node.x
      const max = min + (horizontal ? node.height : node.width)
      const inset = Math.min((max - min) / 4, horizontal ? PORT_INSET_Y : PORT_INSET_X)
      return value >= min + inset && value <= max - inset
    }
    const isSingle = (port: Port) => groups.get(`${port.nodeId}:${port.side}`)?.length === 1
    const free = (port: Port) => (port.side === 'left' || port.side === 'right' ? port.y : port.x)
    const set = (port: Port, value: number) => {
      if (port.side === 'left' || port.side === 'right') port.y = value
      else port.x = value
    }
    for (const { source, target, self } of segments) {
      if (self) continue
      if (!isFacingSides(source.side, target.side)) continue
      const sourceSingle = isSingle(source)
      const targetSingle = isSingle(target)
      if (targetSingle && safe(target, free(source))) set(target, free(source))
      else if (sourceSingle && safe(source, free(target))) set(source, free(target))
    }
  }

  if (order) {
    for (const group of groups.values()) {
      group.sort(
        (a, b) =>
          (plan.get(`${a.edgeIndex}:${a.role}`)?.index ?? 0) - (plan.get(`${b.edgeIndex}:${b.role}`)?.index ?? 0),
      )
      place(group)
    }
  } else {
    // 四边共用同一规则：左右看对端Y，上下看对端X；叠加双向斜率配对与拱桥 LIFO 序。
    for (const group of groups.values()) {
      group.sort((a, b) => {
        const ca = nodes[a.other]
        const cb = nodes[b.other]
        return comparePortPair(
          a,
          b,
          { x: ca.x + ca.width / 2, y: ca.y + ca.height / 2 },
          { x: cb.x + cb.width / 2, y: cb.y + cb.height / 2 },
        )
      })
      place(group)
    }
    let best = [...groups.values()].map(group => [...group])
    let bestScore = Infinity
    const seen = new Set<string>()
    for (let pass = 0; pass < 6; pass++) {
      let inversions = 0
      for (const group of groups.values()) {
        for (let i = 0; i < group.length; i++) {
          for (let j = i + 1; j < group.length; j++) {
            const ra = bidirPortRank.get(group[i])
            const rb = bidirPortRank.get(group[j])
            if (ra && rb && ra.pairKey === rb.pairKey && ra.rank !== rb.rank) {
              if (ra.rank > rb.rank) inversions++
            } else if (
              projectedOrder(group[i], opposite.get(group[i])!) >
              projectedOrder(group[j], opposite.get(group[j])!) + 1e-6
            ) {
              inversions++
            }
          }
        }
      }
      if (inversions < bestScore) {
        bestScore = inversions
        best = [...groups.values()].map(group => [...group])
      }
      const signature = [...groups.values()]
        .map(group => group.map(port => `${edges[port.edgeIndex].id}:${port.role}`).join(','))
        .join('|')
      if (!inversions || seen.has(signature)) break
      seen.add(signature)
      const positions = new Map([...opposite.keys()].map(port => [port, { x: port.x, y: port.y }]))
      for (const group of groups.values()) {
        group.sort((a, b) => comparePortPair(a, b, positions.get(opposite.get(a)!)!, positions.get(opposite.get(b)!)!))
      }
      for (const group of groups.values()) place(group)
    }
    let groupIndex = 0
    for (const group of groups.values()) {
      group.splice(0, group.length, ...best[groupIndex++])
      place(group)
    }
    alignSinglePorts()
  }

  // 3) 同向平行斜线反相偏置（FR-006）：按 place() 一致正轴差向两侧展开中段间距。
  const parallelBuckets = new Map<string, SegmentInput[]>()
  for (const seg of segments) {
    if (seg.self || !isFacingSides(seg.source.side, seg.target.side)) continue
    const key = `${seg.relation.fromNodeId}\0${seg.relation.toNodeId}\0${seg.source.side}\0${seg.target.side}`
    const bucket = parallelBuckets.get(key)
    if (bucket) bucket.push(seg)
    else parallelBuckets.set(key, [seg])
  }
  for (const list of parallelBuckets.values()) {
    if (list.length < 2) continue
    const verticalSide = list[0].source.side === 'left' || list[0].source.side === 'right'
    list.sort(
      (a, b) =>
        (verticalSide ? a.source.y - b.source.y : a.source.x - b.source.x) ||
        (a.relation.id < b.relation.id ? -1 : a.relation.id > b.relation.id ? 1 : 0),
    )
    const k = list.length
    for (let i = 0; i < k; i++) {
      const seg = list[i]
      const axisDelta = verticalSide ? seg.target.y - seg.source.y : seg.target.x - seg.source.x
      const absAxis = Math.abs(axisDelta)
      if (absAxis < PARALLEL_BIAS_MIN_PERP) continue
      const mag = Math.min(PARALLEL_BIAS_MAX, 0.08 * absAxis)
      const rank = k === 2 ? (i === 0 ? -1 : 1) : i - (k - 1) / 2
      const delta = Math.max(-PARALLEL_BIAS_MAX * 1.25, Math.min(PARALLEL_BIAS_MAX * 1.25, mag * rank)) * Math.sign(axisDelta)
      if (Math.abs(delta) > 1e-6) {
        seg.hsBias = -delta
        seg.heBias = delta
      }
    }
  }

  const routed = routeSegments(segments, nodes, options)
  return {
    ports: [...groups.values()].flat(),
    segments: routed.segments,
    hints: routed.hints,
  }
}
