import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PORT_RADIUS,
  createConnections,
  evaluateProxyEdge,
  routeSegments,
  segmentHitsInsetRect,
  segmentsProperlyCross,
} from '../../src/shared/edge-routing.ts'
import type { Box, EdgeRouteHint, Point, Port, PortSide, Rect, RoutedSegment } from '../../src/shared/edge-routing.ts'
import { CARD_WIDTH, DEFAULT_CARD_HEIGHT } from '../../src/shared/layout.ts'

const numbers = (d: string) => d.match(/-?\d+(?:\.\d+)?/g)!.map(Number)
const outwardNormal = (side: PortSide): Point =>
  side === 'left' ? { x: -1, y: 0 } : side === 'right' ? { x: 1, y: 0 } : side === 'top' ? { x: 0, y: -1 } : { x: 0, y: 1 }
const angleDeg = (a: Point, b: Point) => {
  const la = Math.hypot(a.x, a.y)
  const lb = Math.hypot(b.x, b.y)
  assert.ok(la > 1e-6 && lb > 1e-6, '零向量')
  return (Math.acos(Math.max(-1, Math.min(1, (a.x * b.x + a.y * b.y) / (la * lb)))) * 180) / Math.PI
}
const port = (side: PortSide, x: number, y: number, role: Port['role'] = 'out'): Port => ({
  nodeId: role === 'out' ? 'a' : 'b',
  side,
  other: role === 'out' ? 'b' : 'a',
  edgeIndex: 0,
  role,
  x,
  y,
})
const card = (x: number, y: number, width = CARD_WIDTH, height = 88): Rect => ({ x, y, width, height })
const edge = (id: string, fromNodeId: string, toNodeId: string, extra: { type?: string; label?: string } = {}) => ({
  id,
  fromNodeId,
  toNodeId,
  type: extra.type ?? 'dependency',
  ...(extra.label ? { label: extra.label } : {}),
})
const finiteText = (text: string) => !/NaN|Infinity/.test(text)

function routeSingle(
  source: Port,
  target: Port,
  self = false,
  nodes?: Record<string, Rect>,
  label?: string,
): RoutedSegment {
  return routeSegments(
    [
      {
        relation: edge('e0', source.nodeId, target.nodeId, label ? { label } : {}),
        source,
        target,
        vertical: source.side === 'top' || source.side === 'bottom',
        self,
      },
    ],
    nodes,
  ).segments[0]
}

function assertStraight(a: Port, b: Port, context: string) {
  const geom = routeSingle(a, b)
  assert.match(geom.d, /^M-?\d+(?:\.\d+)? -?\d+(?:\.\d+)? L-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?$/, `${context}: 非纯直线 ${geom.d}`)
  const [sx, sy, ex, ey] = numbers(geom.d)
  const arrow = numbers(geom.arrow)
  const stem = numbers(geom.stem)
  // 箭头尖端、短接段与线条共线，且箭头尖端停在输入圆外沿之外。
  const line = { x: ex - sx, y: ey - sy }
  assert.ok(angleDeg(line, { x: arrow[0] - ex, y: arrow[1] - ey }) < 0.01, `${context}: 箭头偏离直线`)
  assert.ok(angleDeg(line, { x: stem[2] - stem[0], y: stem[3] - stem[1] }) < 0.01, `${context}: 短接段偏离直线`)
  assert.ok(Math.hypot(arrow[0] - b.x, arrow[1] - b.y) >= PORT_RADIUS, `${context}: 箭头尖端侵入输入端口圆`)
}

test('SC-001 同排高度不一串联、多端口对单端口与 16px 内小错位均为纯直线且箭头共线', () => {
  const cases: [number, number, number][] = [
    [100, 100, 200],
    [100, 100, 60],
    [100, 120, 300],
    [100, 140, 100],
    [400, 90, 150],
    [400, 105, 80],
    [50, 60, 500],
    [300, 316, 90],
    [300, 284, 90],
    [250, 250, 24],
    [250, 258, 40],
    [800, 790, 120],
  ]
  cases.forEach(([x, y, gap], i) => {
    const dy = ((i % 5) - 2) * 6 // [-12, 12] 范围内的小错位
    assertStraight(port('right', x, y), port('left', x + gap, y + dy, 'in'), `水平 #${i}`)
    assertStraight(port('bottom', y, x), port('top', y + dy, x + gap, 'in'), `垂直 #${i}`)
  })
  assertStraight(port('right', 100, 100), port('left', 224, 116, 'in'), '边界 16px')
})

test('SC-001 同排高矮不一的串联卡片与多端口对单端口经批量路由落在同一水平主干线', () => {
  const nodes = {
    a: card(0, 0, CARD_WIDTH, 88),
    b: card(400, 0, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    c: card(800, 0, CARD_WIDTH, 70),
  }
  const result = createConnections(nodes, [edge('ab', 'a', 'b'), edge('bc', 'b', 'c')])
  const trunkY = result.segments[0].source.y
  for (const segment of result.segments) {
    assert.ok(segment.d.includes(' L') && !segment.d.includes(' C'), segment.d)
    assert.equal(segment.source.y, trunkY)
    assert.equal(segment.target.y, trunkY)
  }

  // 一侧双端口对接对侧单端口：单端口沿安全区投影对齐；越出安全区时保持在卡片内部，不吸入角落。
  const fan = createConnections(
    { a: card(0, 0), b: card(400, 0), c: card(600, 150) },
    [edge('ab', 'a', 'b'), edge('ac', 'a', 'c')],
  )
  const bPort = fan.ports.find(p => p.nodeId === 'b' && p.side === 'left')!
  const aOut = fan.ports.find(p => p.nodeId === 'a' && p.edgeIndex === 0 && p.role === 'out')!
  assert.equal(bPort.y, aOut.y)
  assert.ok(fan.segments[0].d.includes(' L') && !fan.segments[0].d.includes(' C'))
  const cPort = fan.ports.find(p => p.nodeId === 'c' && p.side === 'left')!
  assert.ok(cPort.y >= 150 + 18 && cPort.y <= 150 + 88 - 18, '远端单端口不应被吸入卡片角落')
})

test('SC-002 非自环严格单段、端切向与端口法线一致、箭头沿目标法线对接且控制臂有界', () => {
  const cases: [PortSide, number, number, PortSide, number, number][] = [
    ['right', 100, 100, 'left', 500, 300],
    ['right', 100, 100, 'left', 900, 500],
    ['right', 100, 300, 'left', 500, 100],
    ['bottom', 200, 100, 'top', 300, 500],
    ['bottom', 200, 100, 'top', 700, 400],
    ['top', 400, 500, 'bottom', 300, 100],
    ['right', 500, 100, 'left', 100, 200],
    ['right', 500, 100, 'left', 300, 110],
    ['right', 100, 100, 'top', 400, 300],
    ['bottom', 100, 100, 'left', 400, 300],
    ['right', 100, 100, 'right', 300, 300],
    ['left', 300, 100, 'left', 100, 300],
    ['top', 100, 300, 'top', 400, 100],
    ['bottom', 100, 100, 'bottom', 300, 500],
    ['left', 500, 200, 'right', 100, 400],
    ['right', 100, 100, 'left', 130, 500],
    ['right', 100, 100, 'left', 300, 117],
  ]
  assert.ok(cases.length >= 15)
  cases.forEach(([sa, ax, ay, sb, bx, by], i) => {
    const a = port(sa, ax, ay)
    const b = port(sb, bx, by, 'in')
    const seg = routeSingle(a, b)
    const context = `#${i} ${sa}->${sb}`
    assert.ok(finiteText(`${seg.d} ${seg.arrow} ${seg.stem}`), context)
    assert.equal((seg.d.match(/C/g) ?? []).length, 1, context)
    assert.ok(!seg.d.includes('L'), context)
    const [x0, y0, c1x, c1y, c2x, c2y, x1, y1] = numbers(seg.d)
    const us = outwardNormal(sa)
    const ut = outwardNormal(sb)
    assert.ok(angleDeg({ x: c1x - x0, y: c1y - y0 }, us) < 0.01, `${context} 起点切向`)
    assert.ok(angleDeg({ x: x1 - c2x, y: y1 - c2y }, { x: -ut.x, y: -ut.y }) < 0.01, `${context} 终点切向`)

    // 箭头尖端位于目标端口外法线方向且在输入圆外沿之外，短接段连接曲线终点至箭头底边中点。
    const arrowNums = numbers(seg.arrow)
    const stemNums = numbers(seg.stem)
    assert.ok(angleDeg({ x: arrowNums[0] - bx, y: arrowNums[1] - by }, ut) < 0.01, `${context} 箭头法向`)
    assert.ok(Math.hypot(arrowNums[0] - bx, arrowNums[1] - by) >= PORT_RADIUS, `${context} 箭头距端口圆`)
    assert.ok(Math.hypot(stemNums[0] - x1, stemNums[1] - y1) < 1e-6, `${context} 短接段起点`)

    const dotN = us.x * ut.x + us.y * ut.y
    if (dotN <= 0.5) {
      assert.ok(Math.hypot(c1x - x0, c1y - y0) <= 120 + 1e-6, `${context} 起点控制臂`)
      assert.ok(Math.hypot(x1 - c2x, y1 - c2y) <= 120 + 1e-6, `${context} 终点控制臂`)
    }
    if (dotN < -0.5) {
      const dParallel = (x1 - x0) * us.x + (y1 - y0) * us.y
      if (dParallel >= 24) assert.ok(Math.hypot(c1x - x0, c1y - y0) <= 110 + 1e-6, `${context} 正向控制臂`)
    }
  })

  // 自环保持卡片外侧两段平滑回环。
  const loop = createConnections({ a: card(0, 0) }, [edge('loop', 'a', 'a')])
  assert.equal((loop.segments[0].d.match(/C/g) ?? []).length, 2)
  assert.ok(finiteText(loop.segments[0].d))
})

test('SC-002 穿过无关卡片的斜连线保持单段、不换边，也不为避让绕行', () => {
  const nodes = { a: card(0, 0), b: card(900, 400), m: card(400, 150) }
  const result = createConnections(nodes, [edge('ab', 'a', 'b')])
  const segment = result.segments[0]
  assert.equal(segment.source.side, 'right')
  assert.equal(segment.target.side, 'left')
  assert.equal((segment.d.match(/C/g) ?? []).length, 1)
  assert.equal(result.hints.get('ab')?.archActive, undefined)
})

test('SC-003 同排/同列正面直挡转同侧单段拱桥，斜向与浅擦边不换边', () => {
  const row = { a: card(0, 0), m: card(400, 0), b: card(800, 0) }
  const rowEdges = [edge('am', 'a', 'm'), edge('mb', 'm', 'b'), edge('ab', 'a', 'b')]
  const rowResult = createConnections(row, rowEdges)
  const [am, mb, ab] = rowResult.segments
  assert.equal(am.source.side, 'right')
  assert.equal(mb.target.side, 'left')
  assert.equal(ab.source.side, 'top')
  assert.equal(ab.target.side, 'top')
  assert.equal((ab.d.match(/C/g) ?? []).length, 1)
  assert.equal(rowResult.hints.get('ab')?.archActive, true)
  const nums = numbers(ab.d)
  const ys = nums.filter((_, i) => i % 2 === 1)
  assert.ok(Math.min(...ys) < 0, '拱桥应抬升到卡片顶部之上')

  const column = { a: card(0, 0), m: card(0, 200), b: card(0, 400) }
  const colResult = createConnections(column, [edge('ab', 'a', 'b')])
  assert.equal(colResult.segments[0].source.side, 'left')
  assert.equal(colResult.segments[0].target.side, 'left')

  // 浅擦边：中间卡仅浅侵入水平连线走廊，不触发换边拱桥。
  const grazing = { a: card(0, 0), b: card(800, 0), m: card(400, 30) }
  const grazeResult = createConnections(grazing, [edge('ab', 'a', 'b')])
  assert.equal(grazeResult.segments[0].source.side, 'right')
  assert.equal(grazeResult.segments[0].target.side, 'left')
})

test('SC-003 仅导图外侧边缘且外侧无卡片时允许同侧拱桥，内部列/行一律穿底直连', () => {
  const atlas = {
    l1: card(40, 0),
    l2: card(40, 220),
    l3: card(40, 440),
    m1: card(360, 110, 220, 88),
    m2: card(360, 220, 220, 88),
    m3: card(370, 440, 220, 88),
    r1: card(630, 0, 225, 88),
    r2: card(660, 110, 235, 88),
    r3: card(660, 220, 235, 88),
    r4: card(660, 440, 235, 88),
    r5: card(670, 560, 210, 88),
  }
  const result = createConnections(atlas, [edge('mid', 'm1', 'm3'), edge('outer', 'r1', 'r5')])
  const [mid, outer] = result.segments
  // 内部列（左右两侧都有卡片）不得向左右绕拱桥，保持 bottom -> top 穿底直连。
  assert.equal(mid.source.side, 'bottom')
  assert.equal(mid.target.side, 'top')
  assert.equal(result.hints.get('mid')?.archActive, undefined)
  // 最右外侧列（右侧外部无卡片）允许走右侧外沿单段拱桥。
  assert.equal(outer.source.side, 'right')
  assert.equal(outer.target.side, 'right')
  assert.equal((outer.d.match(/C/g) ?? []).length, 1)
  assert.equal(result.hints.get('outer')?.archActive, true)

  // 内部行（上下两侧均有其他卡片）同样不绕拱桥，保持 right -> left 穿底直连。
  const innerRow = {
    top: card(400, 0),
    a: card(0, 200),
    m: card(400, 200),
    b: card(800, 200),
    bottom: card(400, 400),
  }
  const rowRes = createConnections(innerRow, [edge('ab', 'a', 'b')])
  assert.equal(rowRes.segments[0].source.side, 'right')
  assert.equal(rowRes.segments[0].target.side, 'left')
  assert.ok(rowRes.segments[0].d.includes(' L') && !rowRes.segments[0].d.includes(' C'))

  // 仅底行外侧（上方有卡片、下方无卡片）只允许走 bottom -> bottom，不走 top。
  const bottomRow = {
    top: card(400, 0),
    a: card(0, 200),
    m: card(400, 200),
    b: card(800, 200),
  }
  const bottomRes = createConnections(bottomRow, [edge('ab', 'a', 'b')])
  assert.equal(bottomRes.segments[0].source.side, 'bottom')
  assert.equal(bottomRes.segments[0].target.side, 'bottom')
})

test('SC-005 拖拽进出临界线的滞回切换每个方向至多一次', () => {
  const edges = [edge('ab', 'a', 'b')]
  let hints: ReadonlyMap<string, EdgeRouteHint> | undefined
  const frame = (oy: number) => {
    const result = createConnections({ a: card(0, 0), b: card(800, 0), m: card(400, oy) }, edges, undefined, {
      hints,
      dragging: true,
    })
    hints = result.hints
    return result.hints.get('ab')?.archActive === true
  }
  const sweep = (from: number, to: number) => {
    const step = from < to ? 1 : -1
    let switches = 0
    let flipAt = Number.NaN
    let previous = frame(from)
    for (let oy = from + step; oy !== to + step; oy += step) {
      const now = frame(oy)
      if (now !== previous) {
        switches++
        flipAt = oy
      }
      previous = now
    }
    return { switches, flipAt }
  }
  const away = sweep(0, 60)
  assert.equal(away.switches, 1)
  const back = sweep(60, 0)
  assert.equal(back.switches, 1)
  assert.ok(away.flipAt > back.flipAt, `退出点 ${away.flipAt} 应晚于进入点 ${back.flipAt}`)
})

test('SC-004 关系胶囊经公开路由接口沿线避开卡片与已放胶囊，极短边与空白标签稳定回退', () => {
  const a = port('right', CARD_WIDTH, 43)
  const b = port('left', 800, 43, 'in')
  const baseNodes = { a: card(0, 0), b: card(800, 0) }
  const overlapsCard = (p: Point, rects: readonly Rect[], halfW = 20, halfH = 11) =>
    rects.some(r => p.x + halfW > r.x && p.x - halfW < r.x + r.width && p.y + halfH > r.y && p.y - halfH < r.y + r.height)

  // 1) 无遮挡水平边：胶囊落在水平线中段且不压卡片
  const open = routeSingle(a, b, false, baseNodes, '依赖')
  assert.ok(Math.abs(open.label.y - 43) < 1e-6)
  assert.ok(open.label.x > CARD_WIDTH && open.label.x < 800)
  assert.equal(overlapsCard(open.label, Object.values(baseNodes)), false)

  // 2) 中点被障碍卡挡住时沿线平移避开障碍卡
  const obstacle = card(440, 20, 156, 50)
  const avoided = routeSingle(a, b, false, { ...baseNodes, m: obstacle }, '依赖')
  assert.equal(overlapsCard(avoided.label, [...Object.values(baseNodes), obstacle]), false)
  assert.ok(Math.abs(avoided.label.y - 43) < 1e-6)

  // 3) 多条同走廊有标注边互不重叠；纯空白标签不干扰相邻标注
  const dual = routeSegments(
    [
      { relation: edge('e1', 'a', 'b', { label: '依赖' }), source: a, target: b, vertical: false, self: false },
      { relation: edge('e2', 'a', 'b', { label: '依赖' }), source: a, target: b, vertical: false, self: false },
      { relation: edge('e3', 'a', 'b', { label: '  ' }), source: a, target: b, vertical: false, self: false },
    ],
    baseNodes,
  )
  assert.notDeepEqual(dual.segments[0].label, dual.segments[1].label)
  assert.ok(Number.isFinite(dual.segments[2].label.x) && Number.isFinite(dual.segments[2].label.y))

  // 4) 极短边稳定回退为有限中点坐标
  const shortSeg = routeSingle(port('right', CARD_WIDTH, 43), port('left', 260, 43, 'in'), false, {
    a: card(0, 0),
    b: card(260, 0),
  }, '依赖')
  assert.ok(Number.isFinite(shortSeg.label.x) && Number.isFinite(shortSeg.label.y))
  assert.ok(shortSeg.label.x >= CARD_WIDTH && shortSeg.label.x <= 260)

  const labelled = createConnections(baseNodes, [edge('ab', 'a', 'b', { label: '推出' })])
  assert.ok(Number.isFinite(labelled.segments[0].label.x) && Number.isFinite(labelled.segments[0].label.y))
})

test('SC-006 零尺寸与重叠卡片零 NaN，40 节点 60+ 边批量耗时远低于帧预算且不改写输入', () => {
  const degenerate = Object.fromEntries(['a', 'b', 'c'].map(id => [id, card(10, 10, 0, 0)]))
  const loops = [edge('ab', 'a', 'b'), edge('ba', 'b', 'a'), edge('bc', 'b', 'c'), edge('aa', 'a', 'a')]
  const bad = createConnections(degenerate, loops)
  for (const segment of bad.segments) {
    assert.ok(finiteText(`${segment.d} ${segment.arrow} ${segment.stem}`), segment.d)
    assert.ok(Number.isFinite(segment.label.x) && Number.isFinite(segment.label.y))
  }
  assert.ok(bad.ports.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)))

  const nodes: Record<string, Rect> = {}
  for (let i = 0; i < 40; i++) nodes[`n${i}`] = card((i % 8) * 300, Math.floor(i / 8) * 180, CARD_WIDTH, 88 + (i % 3) * 20)
  const edges = []
  for (let i = 0; i < 65; i++) edges.push(edge(`e${i}`, `n${i % 40}`, `n${(i * 7 + 3) % 40}`, i % 4 === 0 ? { label: `关系${i}` } : {}))
  const snapshot = JSON.stringify(nodes)
  const started = performance.now()
  const result = createConnections(nodes, edges)
  const elapsed = performance.now() - started
  assert.equal(JSON.stringify(nodes), snapshot)
  assert.equal(result.segments.length, edges.length)
  assert.ok(result.segments.every(s => finiteText(s.d)))
  assert.ok(elapsed < 100, `耗时 ${elapsed}ms`)
  const again = routeSegments(result.segments, nodes)
  assert.equal(again.segments.length, edges.length)
})

function samplePathPoints(d: string, steps = 40): Point[] {
  const nums = numbers(d)
  const pts: Point[] = []
  if (d.includes(' C')) {
    const [x0, y0, c1x, c1y, c2x, c2y, x1, y1] = nums
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      const u = 1 - t
      pts.push({
        x: u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x1,
        y: u * u * u * y0 + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * y1,
      })
    }
  } else {
    const [x0, y0, x1, y1] = nums
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      pts.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t })
    }
  }
  return pts
}

function polylinesCross(a: readonly Point[], b: readonly Point[]): boolean {
  for (let i = 0; i + 1 < a.length; i++) {
    for (let j = 0; j + 1 < b.length; j++) {
      if (segmentsProperlyCross(a[i], a[i + 1], b[j], b[j + 1])) return true
    }
  }
  return false
}

function pointToSegDist(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y)
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq))
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t))
}

function minPolylineDistance(a: readonly Point[], b: readonly Point[]): number {
  let min = Infinity
  for (const p of a) {
    for (let j = 0; j + 1 < b.length; j++) {
      const d = pointToSegDist(p, b[j], b[j + 1])
      if (d < min) min = d
    }
  }
  for (const p of b) {
    for (let i = 0; i + 1 < a.length; i++) {
      const d = pointToSegDist(p, a[i], a[i + 1])
      if (d < min) min = d
    }
  }
  return min
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0
}

function approxPillBox(label: string, x: number, y: number, maxWidth?: number): Box {
  let width = 16
  for (const ch of label.trim()) width += ch.charCodeAt(0) > 127 ? 11.2 : 6.4
  const w = Math.max(40, Math.min(maxWidth ?? 260, width))
  return { x0: x - w / 2, y0: y - 11, x1: x + w / 2, y1: y + 11 }
}

function renderedPortAndArrowBoxes(seg: RoutedSegment): [Box, Box] {
  const outBox: Box = {
    x0: seg.source.x - PORT_RADIUS,
    y0: seg.source.y - PORT_RADIUS,
    x1: seg.source.x + PORT_RADIUS,
    y1: seg.source.y + PORT_RADIUS,
  }
  const arrowNums = numbers(seg.arrow)
  const xs = [seg.target.x - PORT_RADIUS, seg.target.x + PORT_RADIUS, arrowNums[0], arrowNums[2], arrowNums[4]]
  const ys = [seg.target.y - PORT_RADIUS, seg.target.y + PORT_RADIUS, arrowNums[1], arrowNums[3], arrowNums[5]]
  const inBox: Box = {
    x0: Math.min(...xs),
    y0: Math.min(...ys),
    x1: Math.max(...xs),
    y1: Math.max(...ys),
  }
  return [outBox, inBox]
}

test('014 SC-003 双向斜线（水平与垂直）0 交叉且净空 >= 16px，慢速拖拽跨临界翻转 <= 1 次', () => {
  for (const dy of [24, 48, 60, 120, 162]) {
    for (const sign of [1, -1]) {
      const nodes = {
        a: card(66, 260, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
        b: card(393, 260 + sign * dy, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
      }
      const res = createConnections(nodes, [edge('ab', 'a', 'b'), edge('ba', 'b', 'a')])
      const p0 = samplePathPoints(res.segments[0].d, 40)
      const p1 = samplePathPoints(res.segments[1].d, 40)
      assert.equal(polylinesCross(p0, p1), false, `水平双向 dy=${sign * dy} 不应交叉`)
      const dist = minPolylineDistance(p0, p1)
      assert.ok(dist >= 16, `水平双向 dy=${sign * dy} 最小间距 ${dist.toFixed(2)} < 16`)
    }
  }

  for (const dx of [200, -200]) {
    const nodes = { a: card(300, 110, CARD_WIDTH, 88), b: card(300 + dx, 300, CARD_WIDTH, 88) }
    const res = createConnections(nodes, [edge('ab', 'a', 'b'), edge('ba', 'b', 'a')])
    const p0 = samplePathPoints(res.segments[0].d, 40)
    const p1 = samplePathPoints(res.segments[1].d, 40)
    assert.equal(polylinesCross(p0, p1), false, `垂直双向 dx=${dx} 不应交叉`)
    const dist = minPolylineDistance(p0, p1)
    assert.ok(dist >= 16, `垂直双向 dx=${dx} 最小间距 ${dist.toFixed(2)} < 16`)
  }

  const bidirEdges = [edge('ab', 'a', 'b'), edge('ba', 'b', 'a')]
  const runSweep = (from: number, to: number) => {
    const step = from < to ? 2 : -2
    let hints: ReadonlyMap<string, EdgeRouteHint> | undefined
    let switches = 0
    let prev: boolean | undefined
    for (let dy = from; step > 0 ? dy <= to : dy >= to; dy += step) {
      const res = createConnections(
        { a: card(66, 260, CARD_WIDTH, DEFAULT_CARD_HEIGHT), b: card(393, 260 + dy, CARD_WIDTH, DEFAULT_CARD_HEIGHT) },
        bidirEdges,
        undefined,
        { hints, dragging: true },
      )
      hints = res.hints
      const state = res.segments[0].source.y > res.segments[1].target.y
      if (prev !== undefined && state !== prev) switches++
      prev = state
    }
    return switches
  }
  assert.ok(runSweep(60, -60) <= 1)
  assert.ok(runSweep(-60, 60) <= 1)
})

test('014 SC-003 同向面对面平行斜线（四向）中段分离净空 >= 14px 且 0 交叉', () => {
  const cases: { name: string; nodes: Record<string, Rect> }[] = [
    { name: '左到右斜下', nodes: { a: card(66, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT), b: card(393, 272, CARD_WIDTH, DEFAULT_CARD_HEIGHT) } },
    { name: '右到左斜上', nodes: { a: card(393, 272, CARD_WIDTH, DEFAULT_CARD_HEIGHT), b: card(66, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT) } },
    { name: '上到下斜右', nodes: { a: card(66, 110, CARD_WIDTH, 88), b: card(266, 300, CARD_WIDTH, 88) } },
    { name: '下到上斜左', nodes: { a: card(266, 300, CARD_WIDTH, 88), b: card(66, 110, CARD_WIDTH, 88) } },
  ]
  for (const item of cases) {
    const res = createConnections(item.nodes, [
      edge('e1', 'a', 'b', { type: 'dependency' }),
      edge('e2', 'a', 'b', { type: 'supplement' }),
    ])
    const p0 = samplePathPoints(res.segments[0].d, 40)
    const p1 = samplePathPoints(res.segments[1].d, 40)
    assert.equal(polylinesCross(p0, p1), false, `${item.name} 平行斜线不应交叉`)
    const dist = minPolylineDistance(p0, p1)
    assert.ok(dist >= 14, `${item.name} 最小间距 ${dist.toFixed(2)} < 14`)
  }
})

test('014 SC-003 同端嵌套外侧拱桥 0 交叉分层且外层高于内层，阶梯窄分组外侧拱桥不被远处宽组误杀', () => {
  const nestedNodes = {
    l1: card(66, 110),
    l2: card(66, 272),
    r1: card(393, 110),
    r2: card(393, 272),
    r3: card(393, 434),
    r4: card(393, 596),
    r5: card(393, 758),
  }
  const nested = createConnections(nestedNodes, [edge('short', 'r1', 'r3'), edge('long', 'r1', 'r5')])
  const [innerSeg, outerSeg] = nested.segments
  assert.equal(innerSeg.source.side, 'right')
  assert.equal(outerSeg.source.side, 'right')
  assert.ok((outerSeg.archLane ?? 0) > (innerSeg.archLane ?? 0), '外层长拱桥应分配更高轨道')
  const innerPts = samplePathPoints(innerSeg.d, 40)
  const outerPts = samplePathPoints(outerSeg.d, 40)
  assert.equal(polylinesCross(innerPts, outerPts), false, '同端嵌套拱桥不得交叉')
  const dist = minPolylineDistance(innerPts, outerPts)
  assert.ok(dist >= 6, `嵌套拱桥净空 ${dist.toFixed(2)} < 6`)
  assert.ok(
    Math.max(...outerPts.map(p => p.x)) > Math.max(...innerPts.map(p => p.x)),
    '外层拱桥拱顶应严格高于内层',
  )

  const staircase = {
    w1: card(66, 110),
    w2: card(393, 110),
    w3: card(720, 110),
    n1: card(66, 360),
    n2: card(393, 360),
    n3: card(393, 520),
    n4: card(393, 680),
  }
  const stairRes = createConnections(staircase, [edge('skip', 'n2', 'n4')])
  assert.equal(stairRes.segments[0].source.side, 'right')
  assert.equal(stairRes.segments[0].target.side, 'right')
  assert.equal(stairRes.hints.get('skip')?.archActive, true)
})

test('014 SC-003 顶拱标题护栏 min_y > group.y + 34、左拱画布左缘 >= 10 且田字右列左拱不侵入左列分组', () => {
  const singleGroup: Rect[] = [{ x: 42, y: 48, width: 938, height: 178 }]
  const singleRow = { a: card(66, 110), m: card(393, 110), b: card(720, 110) }
  const preferBottom = createConnections(singleRow, [edge('ab', 'a', 'b')], undefined, { groups: singleGroup })
  assert.equal(preferBottom.segments[0].source.side, 'bottom')

  const twoRowGroup: Rect[] = [{ x: 42, y: 48, width: 938, height: 340 }]
  const twoRows = {
    a: card(66, 110),
    m: card(393, 110),
    b: card(720, 110),
    d1: card(66, 272),
    d2: card(393, 272),
    d3: card(720, 272),
  }
  const topArchRes = createConnections(twoRows, [edge('ab', 'a', 'b')], undefined, { groups: twoRowGroup })
  assert.equal(topArchRes.segments[0].source.side, 'top')
  const topPts = samplePathPoints(topArchRes.segments[0].d, 40)
  const minY = Math.min(...topPts.map(p => p.y))
  assert.ok(minY > twoRowGroup[0].y + 34, `顶拱 min_y=${minY.toFixed(2)} 压近分组标题`)

  const leftEdgeNodes = {
    a: card(66, 110),
    m: card(66, 272),
    b: card(66, 434),
    r: card(393, 272),
  }
  const leftArchRes = createConnections(leftEdgeNodes, [edge('ab', 'a', 'b')], undefined, {
    groups: [{ x: 42, y: 48, width: 611, height: 500 }],
  })
  assert.equal(leftArchRes.segments[0].source.side, 'left')
  const leftPts = samplePathPoints(leftArchRes.segments[0].d, 40)
  const minX = Math.min(...leftPts.map(p => p.x))
  assert.ok(minX >= 10 - 1e-6, `左拱 min_x=${minX.toFixed(2)} < 10`)

  const gridGroups: Rect[] = [
    { x: 42, y: 48, width: 611, height: 500 },
    { x: 701, y: 48, width: 611, height: 500 },
  ]
  const gridRightNodes = {
    a: card(725, 110),
    m: card(725, 272),
    b: card(725, 434),
    r: card(1052, 272),
  }
  const gridLeftArch = createConnections(gridRightNodes, [edge('ab', 'a', 'b')], undefined, { groups: gridGroups })
  assert.equal(gridLeftArch.segments[0].source.side, 'left')
  const gridPts = samplePathPoints(gridLeftArch.segments[0].d, 40)
  const gridMinX = Math.min(...gridPts.map(p => p.x))
  const leftGroupRight = gridGroups[0].x + gridGroups[0].width
  assert.ok(gridMinX >= leftGroupRight + 6 - 1e-6, `右列左拱 min_x=${gridMinX.toFixed(2)} 侵入左列组右界 ${leftGroupRight}`)
})

test('014 SC-004 8 边多组标注场景（交叉斜线 + 91px 短横边 + 32px 短竖边）胶囊四维零冲突', () => {
  const nodes: Record<string, Rect> = {
    u1: card(66, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    u2: card(393, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    u3: card(720, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    u1b: card(66, 272, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    d1: card(66, 520, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    d2: card(393, 520, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    d3: card(720, 520, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
  }
  const edges = [
    edge('diag1', 'u1b', 'd2', { label: '驱动' }),
    edge('diag2', 'u2', 'd1', { label: '约束' }),
    edge('diag3', 'u2', 'd3', { label: '演化' }),
    edge('diag4', 'u3', 'd2', { label: '反馈' }),
    edge('sh1', 'u1', 'u2', { label: '前置条件链' }),
    edge('sh2', 'u2', 'u3', { label: '直接推导链' }),
    edge('sh3', 'd1', 'd2', { label: '结论延续链' }),
    edge('sv1', 'u1', 'u1b', { label: '细分' }),
  ]
  const res = createConnections(nodes, edges)
  const cardList = Object.values(nodes)

  const chords = res.segments.map(seg => {
    const pts = samplePathPoints(seg.d, 3)
    return [
      [pts[0], pts[1]],
      [pts[1], pts[2]],
      [pts[2], pts[3]],
    ] as [Point, Point][]
  })
  const portBoxes: Box[] = res.segments.flatMap(renderedPortAndArrowBoxes)
  const pillBoxes = res.segments.map(seg =>
    approxPillBox(seg.relation.label!, seg.label.x, seg.label.y, seg.label.maxWidth),
  )

  for (let i = 0; i < res.segments.length; i++) {
    const seg = res.segments[i]
    const box = pillBoxes[i]
    const boxRect: Rect = { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 }
    // 1) 不压任意卡片
    for (const c of cardList) {
      assert.equal(boxesOverlap(box, { x0: c.x, y0: c.y, x1: c.x + c.width, y1: c.y + c.height }), false, `胶囊 ${seg.relation.id} 压卡`)
    }
    // 2) 不压其他已放胶囊
    for (let j = i + 1; j < pillBoxes.length; j++) {
      assert.equal(boxesOverlap(box, pillBoxes[j]), false, `胶囊 ${seg.relation.id} 与 ${res.segments[j].relation.id} 重叠`)
    }
    // 3) 不压其他连线弦
    for (let j = 0; j < chords.length; j++) {
      if (j === i) continue
      for (const [a, b] of chords[j]) {
        assert.equal(segmentHitsInsetRect(a, b, boxRect, 0), false, `胶囊 ${seg.relation.id} 压他线 ${res.segments[j].relation.id}`)
      }
    }
    // 4) 不压全部端口与箭头几何
    for (const pb of portBoxes) {
      assert.equal(boxesOverlap(box, pb), false, `胶囊 ${seg.relation.id} 压端口/箭头`)
    }
  }

  // 3 条 91px 水平短边输出自适应收窄 maxWidth 且落在两卡净空中央区域（同时避让右侧箭头）
  for (const id of ['sh1', 'sh2', 'sh3']) {
    const seg = res.segments.find(s => s.relation.id === id)!
    assert.ok(seg.label.maxWidth !== undefined && seg.label.maxWidth < 91 && seg.label.maxWidth >= 54)
    const gapMid = (seg.source.x + seg.target.x) / 2
    assert.ok(Math.abs(seg.label.x - gapMid) <= 10)
  }

  // 32px 竖向短边停靠走廊侧鞍
  const sv = res.segments.find(s => s.relation.id === 'sv1')!
  const shaftX = (sv.source.x + sv.target.x) / 2
  assert.ok(Math.abs(sv.label.x - shaftX) > 10, '竖向短边胶囊应停靠侧鞍走廊')
})

test('014 SC-006 40 节点 / 65 边单次 createConnections 耗时远低于 16ms 帧预算', () => {
  const nodes: Record<string, Rect> = {}
  for (let i = 0; i < 40; i++) nodes[`n${i}`] = card((i % 8) * 327, Math.floor(i / 8) * 180, CARD_WIDTH, 88 + (i % 4) * 30)
  const edges = Array.from({ length: 65 }, (_, i) =>
    edge(`e${i}`, `n${i % 40}`, `n${(i * 7 + 3) % 40}`, i % 3 === 0 ? { label: `关系${i}` } : {}),
  )
  createConnections(nodes, edges)
  const started = performance.now()
  const res = createConnections(nodes, edges)
  const elapsed = performance.now() - started
  assert.equal(res.segments.length, 65)
  assert.ok(elapsed < 16, `单次 createConnections 耗时 ${elapsed.toFixed(2)}ms >= 16ms`)
})

test('长标签胶囊在宽跨距完整展示，中等紧窄水平跨距自动收窄避卡', () => {
  const wideNodes = {
    a: card(66, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    b: card(720, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
  }
  const wideRes = createConnections(wideNodes, [edge('wide', 'a', 'b', { label: '提供 y(x) 平衡关系求解' })])
  assert.equal(wideRes.segments[0].label.maxWidth, undefined)

  const tightNodes = {
    a: card(66, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
    b: card(442, 110, CARD_WIDTH, DEFAULT_CARD_HEIGHT),
  }
  const tightRes = createConnections(tightNodes, [
    edge('tight', 'a', 'b', { label: '提供 y(x) 平衡关系求解并推导临界条件' }),
  ])
  const gap = tightNodes.b.x - (tightNodes.a.x + tightNodes.a.width)
  assert.ok(
    tightRes.segments[0].label.maxWidth !== undefined && tightRes.segments[0].label.maxWidth < gap,
    '紧窄水平边应自动收窄胶囊最大宽度以防压卡',
  )
})

test('共享代理几何原语与真实路由在拉直、拱桥与相交判定上保持一致', () => {
  // 1) 同排无遮挡直连：代理与真实路由均判定为纯直线
  const straightRects = [card(0, 0), card(400, 0)]
  const straightProxy = evaluateProxyEdge(0, 1, straightRects)
  const straightReal = createConnections({ a: straightRects[0], b: straightRects[1] }, [edge('ab', 'a', 'b')])
  assert.equal(straightProxy.isStraight, true)
  assert.equal(straightProxy.isArch, false)
  assert.ok(straightReal.segments[0].d.includes(' L'))

  // 2) 外侧同排直挡：代理与真实路由均选择同侧顶拱且计入遮挡卡数
  const blockedRects = [card(0, 0), card(400, 0), card(800, 0)]
  const archProxy = evaluateProxyEdge(0, 2, blockedRects)
  const archReal = createConnections(
    { a: blockedRects[0], m: blockedRects[1], b: blockedRects[2] },
    [edge('ab', 'a', 'b')],
  )
  assert.equal(archProxy.isArch, true)
  assert.equal(archProxy.archSide, archReal.segments[0].source.side)
  assert.equal(archProxy.blockedCards, 1)
  assert.ok(archProxy.points.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)))

  // 3) 内部行上下皆有卡：代理与真实路由均保持穿底不换拱桥
  const innerRects = [card(0, 200), card(400, 200), card(800, 200), card(400, 0), card(400, 400)]
  const innerProxy = evaluateProxyEdge(0, 2, innerRects)
  const innerReal = createConnections(
    { a: innerRects[0], m: innerRects[1], b: innerRects[2], t: innerRects[3], d: innerRects[4] },
    [edge('ab', 'a', 'b')],
  )
  assert.equal(innerProxy.isArch, false)
  assert.equal(innerReal.hints.get('ab')?.archActive, undefined)

  // 4) 线段穿卡与严格交叉原语
  assert.equal(segmentHitsInsetRect({ x: 0, y: 40 }, { x: 300, y: 40 }, card(100, 0, 100, 80), 4), true)
  assert.equal(segmentHitsInsetRect({ x: 0, y: 2 }, { x: 300, y: 2 }, card(100, 0, 100, 80), 4), false)
  assert.equal(segmentsProperlyCross({ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }, { x: 100, y: 0 }), true)
  assert.equal(segmentsProperlyCross({ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 0 }, { x: 200, y: 50 }), false)
})
