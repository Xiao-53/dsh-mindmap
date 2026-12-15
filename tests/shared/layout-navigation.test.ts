import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CARD_WIDTH,
  fillLayout,
  nodeHeight,
  organizeViewLayout,
  viewBounds,
  relayoutView,
  relayoutViewPartial,
  availableModes,
} from '../../src/shared/layout.ts'
import { createConnections } from '../../src/shared/edge-routing.ts'
import {
  NavigationTransition,
  fitCameraForView,
  focusNodeCamera,
  focusNodeReading,
  neighborFocusZoom,
  viewPath,
  nodeDestination,
  targetReading,
} from '../../src/client/navigation.ts'
import { validateMap } from '../../src/shared/validate-map.ts'
import { emptyMap, sampleMap } from '../support/maps.ts'
import { initialReading } from '../../src/client/reading-state.ts'
test('共享子图采用目标父级路径，关系循环不干扰导航', () => {
  const map = sampleMap()
  assert.deepEqual(viewPath(map, 'child'), ['root', 'child'])
  assert.equal(nodeDestination(map.nodes[0], 'root'), 'child')
  assert.equal(nodeDestination(map.nodes[0], 'child'), undefined)
  assert.equal(validateMap(map).ok, true)
})
test('20 层路径完整，无固定业务层数上限', () => {
  const map = emptyMap()
  let parent = 'root'
  for (let i = 1; i <= 20; i++) {
    const id = `view-${i}`
    const nodeId = `node-${i}`
    map.nodes.push({
      id: nodeId,
      title: id,
      summary: '',
      category: 'blue',
      icon: 'book',
      childViewId: id,
    })
    map.views.push({
      id,
      title: id,
      parentViewId: parent,
      centerNodeId: nodeId,
      occurrences: [],
      groups: [],
      relationIds: [],
    })
    parent = id
  }
  assert.equal(validateMap(map).ok, true)
  assert.equal(viewPath(map, parent).length, 21)
})
test('缺失布局补位无重叠、保留 manual 坐标，清理删除记录，空图合法', () => {
  const map = sampleMap()
  const heights = { 'root/a': 300, 'root/b': 180 }
  let layout = fillLayout(map, undefined, heights)
  const root = layout.views[0]
  root.nodes[0] = { ...root.nodes[0], x: -42, y: 117, manual: true }
  const kept = { ...root.nodes[0] }
  map.nodes.push({
    id: 'c',
    title: '丙',
    summary: '',
    category: 'terra',
    icon: 'formula',
  })
  map.views[0].occurrences.push({ nodeId: 'c' })
  layout = fillLayout(map, layout, heights)
  assert.deepEqual(layout.views[0].nodes[0], kept)
  const list = layout.views[0].nodes
  for (const [i, a] of list.entries())
    for (const b of list.slice(i + 1))
      assert.equal(
        a.x < b.x + b.width &&
          a.x + a.width > b.x &&
          a.y < b.y + nodeHeight(heights, 'root', b.nodeId) &&
          a.y + nodeHeight(heights, 'root', a.nodeId) > b.y,
        false,
      )
  map.views[0].occurrences = map.views[0].occurrences.filter(
    (o) => o.nodeId !== 'b',
  )
  assert.equal(
    fillLayout(map, layout, heights).views[0].nodes.some(
      (n) => n.nodeId === 'b',
    ),
    false,
  )
  assert.deepEqual(fillLayout(emptyMap(), undefined, {}).views[0].nodes, [])
})
function singleViewMap(
  ids: readonly string[],
  relations: { id: string; fromNodeId: string; toNodeId: string; type: 'dependency' | 'supplement' }[] = [],
) {
  const map = emptyMap()
  map.nodes = ids.map((id) => ({ id, title: id, summary: '', category: 'blue', icon: 'book' }))
  map.views[0].occurrences = ids.map((nodeId) => ({ nodeId }))
  map.relations = relations
  map.views[0].relationIds = relations.map((r) => r.id)
  return map
}

test('连线端口落在卡片边界，自环与零间距不会产生非法几何', () => {
  const a = { x: 0, y: 0, width: 200, height: 100 }
  const b = { x: 300, y: 0, width: 200, height: 100 }
  const routed = createConnections({ a, b }, [{ id: 'ab', fromNodeId: 'a', toNodeId: 'b', type: 'dependency' }])
  assert.equal(routed.segments[0].source.x, 200)
  assert.equal(routed.segments[0].target.x, 300)
  assert.ok(!/NaN|Infinity/.test(`${routed.segments[0].d} ${routed.segments[0].arrow} ${routed.segments[0].stem}`))
  const loop = createConnections({ a }, [{ id: 'aa', fromNodeId: 'a', toNodeId: 'a', type: 'dependency' }])
  assert.ok(!/NaN|Infinity/.test(`${loop.segments[0].d} ${loop.segments[0].arrow} ${loop.segments[0].stem}`))
  const zeroGap = createConnections(
    { a, b: { x: 200, y: 0, width: 200, height: 100 } },
    [{ id: 'ab', fromNodeId: 'a', toNodeId: 'b', type: 'dependency' }],
  )
  assert.ok(!/NaN|Infinity/.test(`${zeroGap.segments[0].d} ${zeroGap.segments[0].arrow} ${zeroGap.segments[0].stem}`))
})
test('退出 180ms 后切图，进入 320ms，连续导航只提交最新目标，卸载取消', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const nav = new NavigationTransition()
  const phases: string[] = []
  const commits: string[] = []
  nav.navigate(
    'a',
    false,
    (p) => phases.push(p),
    (id) => commits.push(id),
  )
  t.mock.timers.tick(179)
  assert.equal(commits.length, 0)
  nav.navigate(
    'b',
    false,
    (p) => phases.push(p),
    (id) => commits.push(id),
  )
  t.mock.timers.tick(1)
  assert.deepEqual(commits, ['b'])
  assert.equal(phases.at(-1), 'in')
  t.mock.timers.tick(320)
  assert.equal(phases.at(-1), 'idle')
  nav.navigate(
    'c',
    false,
    (p) => phases.push(p),
    (id) => commits.push(id),
  )
  nav.dispose()
  t.mock.timers.tick(500)
  assert.deepEqual(commits, ['b'])
})
test('减少动态效果立即导航', () => {
  let selected = ''
  const nav = new NavigationTransition()
  nav.navigate(
    'child',
    true,
    () => {},
    (id) => {
      selected = id
    },
  )
  assert.equal(selected, 'child')
  nav.dispose()
})
test('搜索和引用定位居中目标节点，保留其他视图相机', () => {
  const map = sampleMap()
  const layout = fillLayout(map, undefined, {})
  const reading = initialReading('workspace-a', 's1', map)
  reading.cameras.root = { x: -100, y: -200, zoom: 0.7 }
  const next = targetReading(
    reading,
    'child',
    'a',
    layout,
    {},
    { width: 480, height: 600 },
  )
  assert.equal(next.viewId, 'child')
  assert.equal(next.selectedNodeId, 'a')
  assert.deepEqual(next.cameras.root, reading.cameras.root)
  assert.ok(next.cameras.child.zoom >= 1.05)
})


test('邻接排版长链蛇形折行，孤立节点保持原序，环路结果确定', () => {
  const map = emptyMap(), ids = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']
  map.nodes = ids.map(id => ({ id, title: id, summary: '', category: 'blue', icon: 'book' }))
  map.views[0].groups = [{ id: 'g', title: '组', number: '1', category: 'blue' }]
  map.views[0].occurrences = ids.map(nodeId => ({ nodeId, groupId: 'g' }))
  map.relations = ids.slice(1).map((toNodeId, i) => ({ id: `e${i}`, fromNodeId: ids[i], toNodeId, type: 'dependency' }))
  map.views[0].relationIds = map.relations.map(e => e.id)
  for (const view of [fillLayout(map, undefined, {}).views[0], relayoutView(map, 'root', 'vertical', {})]) {
    const byId = new Map(view.nodes.map(n => [n.nodeId, n]))
    assert.equal(byId.get('n3')!.x, byId.get('n4')!.x)
    assert.equal(byId.get('n4')!.y - byId.get('n3')!.y, 162)
    for (let i = 1; i < ids.length; i++) {
      const a = byId.get(ids[i - 1])!, b = byId.get(ids[i])!
      assert.equal(Math.abs(a.x - b.x) / 327 + Math.abs(a.y - b.y) / 162, 1)
    }
  }
  const isolated = fillLayout(singleViewMap(ids), undefined, { 'root/n2': 240 }).views[0].nodes
  const baseX = isolated[0].x
  const baseY = isolated[0].y
  const colStep = isolated[1].x - baseX
  assert.ok(colStep > CARD_WIDTH, '孤立节点列距应大于卡片宽度')
  assert.equal(isolated[2].x - isolated[1].x, colStep)
  assert.equal(isolated[0].y, baseY)
  assert.equal(isolated[1].y, baseY)
  assert.equal(isolated[2].y, baseY)
  assert.ok(isolated[3].y - baseY > 240, '次行应避开首行最高实测卡片高度')
  assert.equal(isolated[3].x, baseX)
  assert.equal(isolated[4].x, baseX + colStep)
  assert.equal(isolated[5].x, baseX + colStep * 2)
  assert.equal(isolated[4].y, isolated[3].y)
  assert.equal(isolated[5].y, isolated[3].y)
  map.relations.push({ id: 'cycle', fromNodeId: 'n6', toNodeId: 'n1', type: 'dependency' })
  map.views[0].relationIds.push('cycle')
  assert.deepEqual(fillLayout(map, undefined, {}), fillLayout(map, undefined, {}))
})

test('枢纽居中且直连节点不被同行第三卡片夹住', () => {
  const ids = ['hub', 'a', 'b', 'c', 'd']
  const edges = ids.slice(1).map(toNodeId => ({ id: toNodeId, fromNodeId: 'hub', toNodeId, type: 'dependency' as const }))
  const nodes = fillLayout(singleViewMap(ids, edges), undefined, {}).views[0].nodes
  const hub = nodes.find(n => n.nodeId === 'hub')!
  const xs = nodes.map(n => n.x)
  assert.ok(hub.x > Math.min(...xs) && hub.x < Math.max(...xs), '枢纽节点应居中于左右列之间')

  const pair = fillLayout(
    singleViewMap(['a', 'middle', 'b'], [{ id: 'ab', fromNodeId: 'a', toNodeId: 'b', type: 'dependency' }]),
    undefined,
    {},
  ).views[0].nodes
  const pA = pair.find(n => n.nodeId === 'a')!
  const pM = pair.find(n => n.nodeId === 'middle')!
  const pB = pair.find(n => n.nodeId === 'b')!
  assert.equal(
    pM.x > Math.min(pA.x, pB.x) && pM.x < Math.max(pA.x, pB.x),
    false,
    '直连节点之间不应被第三张无关卡片夹住',
  )
})

test('小分组紧凑包裹，历史 columns 无损读取且主动重排归一', async () => {
  const { layoutSchema } = await import('../../src/shared/validate-layout.ts')
  const map = sampleMap(), view = map.views[0]
  view.groups = [{ id: 'g', title: '组', number: '1', category: 'blue' }]
  for (const count of [1, 2]) {
    view.occurrences = map.nodes.slice(0, count).map(n => ({ nodeId: n.id, groupId: 'g' }))
    for (const result of [fillLayout(map, undefined, {}).views[0], relayoutView(map, 'root', 'vertical', {})])
      assert.equal(result.groups[0].width, count === 1 ? 284 : 611)
  }
  const previous = fillLayout(map, undefined, {})
  previous.schemaVersion = 2
  previous.views.forEach(v => { v.mode = 'vertical' })
  previous.views[0].mode = 'columns'
  previous.views[0].nodes[0] = { ...previous.views[0].nodes[0], x: -200, y: 47, width: 280, manual: true }
  previous.views[0].groups[0].width = 1058
  assert.ok(layoutSchema.safeParse(previous).success)
  assert.deepEqual(fillLayout(map, previous, { 'root/a': 400 }), previous)
  assert.deepEqual(availableModes(view), ['vertical'])
  assert.equal(relayoutView(map, 'root', 'columns', {}).mode, 'vertical')
  view.groups.push({ id: 'empty', title: '空组', number: '2', category: 'sage' })
  assert.deepEqual(availableModes(view), ['vertical'])
  assert.equal(relayoutView(map, 'root', 'columns', {}).mode, 'vertical')
})

test('按组块宽度适配：不按高度压扁、超高顶部对齐、胶囊延续适配加 10%', () => {
  const map = emptyMap()
  map.nodes = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map(id => ({
    id, title: id, summary: '', category: 'blue', icon: 'book',
  }))
  map.views[0].groups = [
    { id: 'g1', title: '组一', number: '1', category: 'blue' },
    { id: 'g2', title: '组二', number: '2', category: 'sage' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'n1', groupId: 'g1' }, { nodeId: 'n2', groupId: 'g1' }, { nodeId: 'n3', groupId: 'g1' },
    { nodeId: 'n4', groupId: 'g2' }, { nodeId: 'n5', groupId: 'g2' }, { nodeId: 'n6', groupId: 'g2' },
  ]
  const vertical = relayoutView(map, 'root', 'vertical', {})
  const viewport = { width: 800, height: 600 }
  const tallViewport = { width: 800, height: 220 }

  // 纵向图按组块宽度适配，不被极矮视口高度压扁，且高度溢出时顶部对齐（y = 24 - bounds.y * zoom）
  const fitNormal = fitCameraForView(vertical, {}, viewport, 'group')
  const fitShortWindow = fitCameraForView(vertical, {}, tallViewport, 'group')
  assert.ok(Math.abs(fitNormal.zoom - fitShortWindow.zoom) < 1e-9, '高度变化不应压扁按组块宽计算的缩放比')
  assert.ok(Math.abs(fitShortWindow.y - (24 - vertical.groups[0].y * fitShortWindow.zoom)) < 1e-9, '超高视图应顶部对齐')

  // 点击关系胶囊采用适配缩放加 10%，且不改变搜索和引用定位默认缩放
  const layout = { schemaVersion: 2 as const, mapId: map.id, views: [vertical] }
  const reading = initialReading('workspace-a', 's1', map)
  const neighborZoom = neighborFocusZoom(vertical, {}, viewport)
  assert.ok(Math.abs(neighborZoom - Math.min(2.5, fitNormal.zoom + 0.1)) < 1e-9)
  const focused = targetReading(reading, 'root', 'n2', layout, {}, { width: 480, height: 600 }, neighborZoom)
  assert.ok(Math.abs(focused.cameras.root.zoom - neighborZoom) < 1e-9)
  assert.equal(neighborFocusZoom(vertical, {}, { width: 5000, height: 4000 }), 1)
  assert.equal(targetReading(reading, 'root', 'n2', layout, {}, viewport, 3).cameras.root.zoom, 2.5)
})

test('跨分组距离协同对齐、弹性分叉汇合居中与直线吸附（SC-001/SC-002）', () => {
  const map = emptyMap()
  map.nodes = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'c1'].map((id) => ({
    id, title: id, summary: '', category: 'blue', icon: 'book',
  }))
  map.views[0].groups = [
    { id: 'g1', title: '组一', number: '1', category: 'blue' },
    { id: 'g2', title: '组二', number: '2', category: 'sage' },
    { id: 'g3', title: '组三', number: '3', category: 'gold' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'a1', groupId: 'g1' }, { nodeId: 'a2', groupId: 'g1' }, { nodeId: 'a3', groupId: 'g1' },
    { nodeId: 'b1', groupId: 'g2' }, { nodeId: 'b2', groupId: 'g2' }, { nodeId: 'b3', groupId: 'g2' },
    { nodeId: 'c1', groupId: 'g3' },
  ]
  // 组内完全无边，仅跨组平行连线且 g3 单节点连向 g2 最右侧关联节点 b1（对应 a3）
  map.relations = [
    { id: 'r1', fromNodeId: 'a1', toNodeId: 'b2', type: 'dependency' },
    { id: 'r2', fromNodeId: 'a2', toNodeId: 'b3', type: 'dependency' },
    { id: 'r3', fromNodeId: 'a3', toNodeId: 'b1', type: 'dependency' },
    { id: 'r4', fromNodeId: 'b1', toNodeId: 'c1', type: 'dependency' },
  ]
  map.views[0].relationIds = map.relations.map((r) => r.id)
  for (const view of [fillLayout(map, undefined, {}).views[0], relayoutView(map, 'root', 'vertical', {})]) {
    const byId = new Map(view.nodes.map((n) => [n.nodeId, n]))
    assert.equal(byId.get('b2')!.x, byId.get('a1')!.x)
    assert.equal(byId.get('b3')!.x, byId.get('a2')!.x)
    assert.equal(byId.get('b1')!.x, byId.get('a3')!.x)
    assert.equal(byId.get('c1')!.x, byId.get('b1')!.x)
    assert.equal(view.groups[2].x, 42)
    assert.equal(view.groups[2].width, view.groups[0].width)
  }

  // 1 -> 2 -> 1 菱形与 1 -> 3 一分三居中对齐
  const diamond = fillLayout(
    singleViewMap(
      ['top', 'left', 'right', 'bottom'],
      [
        { id: 'e1', fromNodeId: 'top', toNodeId: 'left', type: 'dependency' },
        { id: 'e2', fromNodeId: 'top', toNodeId: 'right', type: 'dependency' },
        { id: 'e3', fromNodeId: 'left', toNodeId: 'bottom', type: 'dependency' },
        { id: 'e4', fromNodeId: 'right', toNodeId: 'bottom', type: 'dependency' },
      ],
    ),
    undefined,
    {},
  ).views[0].nodes
  const dById = new Map(diamond.map((n) => [n.nodeId, n]))
  const dTop = dById.get('top')!
  const dLeft = dById.get('left')!
  const dRight = dById.get('right')!
  const dBottom = dById.get('bottom')!
  assert.equal(dTop.x, dBottom.x)
  assert.notEqual(dLeft.x, dRight.x)
  assert.ok(Math.min(dLeft.x, dRight.x) <= dTop.x && dTop.x <= Math.max(dLeft.x, dRight.x))
  assert.ok(dLeft.y > dTop.y && dBottom.y > dLeft.y && dLeft.y === dRight.y)

  const fanOut = fillLayout(
    singleViewMap(
      ['root', 'c1', 'c2', 'c3'],
      [
        { id: 'f1', fromNodeId: 'root', toNodeId: 'c1', type: 'dependency' },
        { id: 'f2', fromNodeId: 'root', toNodeId: 'c2', type: 'dependency' },
        { id: 'f3', fromNodeId: 'root', toNodeId: 'c3', type: 'dependency' },
      ],
    ),
    undefined,
    {},
  ).views[0].nodes
  const fById = new Map(fanOut.map((n) => [n.nodeId, n]))
  const fRoot = fById.get('root')!
  const fChildren = ['c1', 'c2', 'c3'].map((id) => fById.get(id)!)
  assert.ok(Math.min(...fChildren.map((c) => c.x)) < fRoot.x && fRoot.x < Math.max(...fChildren.map((c) => c.x)))
  assert.equal(fChildren[0].y, fChildren[1].y)
  assert.equal(fChildren[1].y, fChildren[2].y)
  assert.ok(fChildren[0].y > fRoot.y)
})

test('增量新增节点围绕已定位邻居就近落位，满载 20 节点环路图确定性零重叠（SC-003/SC-004）', () => {
  const map = sampleMap()
  const base = fillLayout(map, undefined, {})
  base.views[0].nodes = base.views[0].nodes.map((n) =>
    n.nodeId === 'b' ? { ...n, x: 900, y: 400, manual: true } : n,
  )
  const keptB = { ...base.views[0].nodes[1] }
  map.nodes.push({ id: 'c', title: '丙', summary: '', category: 'plum', icon: 'spark' })
  map.views[0].occurrences.push({ nodeId: 'c' })
  map.relations.push({ id: 'bc', fromNodeId: 'b', toNodeId: 'c', type: 'dependency' })
  map.views[0].relationIds.push('bc')
  const updated = fillLayout(map, base, {})
  const uById = new Map(updated.views[0].nodes.map((n) => [n.nodeId, n]))
  assert.deepEqual(uById.get('b'), keptB)
  const placedC = uById.get('c')!
  assert.ok(Math.hypot(placedC.x - keptB.x, placedC.y - keptB.y) <= 1.5 * 327)

  // 20 节点 / 30 边含环路多分组视图重复执行 10 次结果完全一致且零重叠
  const big = emptyMap()
  big.nodes = Array.from({ length: 20 }, (_, i) => ({
    id: `n${i}`, title: `N${i}`, summary: '', category: 'blue', icon: 'book',
  }))
  big.views[0].groups = [
    { id: 'g1', title: '组1', number: '1', category: 'blue' },
    { id: 'g2', title: '组2', number: '2', category: 'sage' },
    { id: 'g3', title: '组3', number: '3', category: 'gold' },
  ]
  big.views[0].occurrences = big.nodes.map((n, i) => ({
    nodeId: n.id,
    groupId: i < 7 ? 'g1' : i < 14 ? 'g2' : 'g3',
  }))
  big.relations = Array.from({ length: 30 }, (_, i) => ({
    id: `e${i}`,
    fromNodeId: `n${i % 20}`,
    toNodeId: `n${(i * 3 + 1) % 20}`,
    type: i % 4 === 0 ? 'supplement' : 'dependency',
  }))
  big.views[0].relationIds = big.relations.map((r) => r.id)
  const firstRun = fillLayout(big, undefined, {})
  for (let i = 0; i < 9; i++) {
    assert.deepEqual(fillLayout(big, undefined, {}), firstRun)
  }
  for (const mode of availableModes(big.views[0])) {
    const view = relayoutView(big, 'root', mode, {})
    for (let i = 0; i < view.nodes.length; i++) {
      for (let j = i + 1; j < view.nodes.length; j++) {
        const a = view.nodes[i], b = view.nodes[j]
        assert.equal(
          a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + 130 && a.y + 130 > b.y,
          false,
        )
      }
    }
  }
})

test('全视图严格对齐离散网格列、填满顶行并统一垂直分组框宽（截图1：斯大林结构）', () => {
  const map = emptyMap()
  map.nodes = [
    { id: 'struggle', title: '党内权力斗争', summary: '', category: 'gold', icon: 'book' },
    { id: 'secretary', title: '总书记之路', summary: '', category: 'gold', icon: 'branch' },
    { id: 'nationalities', title: '民族事务人民委员', summary: '', category: 'gold', icon: 'book' },
    { id: 'five_year', title: '五年计划与工业化', summary: '', category: 'sage', icon: 'grid' },
    { id: 'collectivization', title: '农业集体化', summary: '', category: 'sage', icon: 'grid' },
    { id: 'purge', title: '大清洗', summary: '', category: 'terra', icon: 'alert' },
    { id: 'war', title: '卫国战争', summary: '', category: 'terra', icon: 'book' },
    { id: 'yalta', title: '雅尔塔体系', summary: '', category: 'plum', icon: 'link' },
  ]
  map.views[0].groups = [
    { id: 'g2', title: '2 掌权与改造', number: '2', category: 'gold' },
    { id: 'g3', title: '3 统治与战争', number: '3', category: 'sage' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'struggle', groupId: 'g2' },
    { nodeId: 'secretary', groupId: 'g2' },
    { nodeId: 'nationalities', groupId: 'g2' },
    { nodeId: 'five_year', groupId: 'g3' },
    { nodeId: 'collectivization', groupId: 'g3' },
    { nodeId: 'purge', groupId: 'g3' },
    { nodeId: 'war', groupId: 'g3' },
    { nodeId: 'yalta', groupId: 'g3' },
  ]
  map.relations = [
    { id: 'r1', fromNodeId: 'nationalities', toNodeId: 'secretary', type: 'dependency' },
    { id: 'r2', fromNodeId: 'secretary', toNodeId: 'struggle', type: 'dependency' },
    { id: 'r3', fromNodeId: 'struggle', toNodeId: 'five_year', type: 'dependency' },
    { id: 'r4', fromNodeId: 'struggle', toNodeId: 'purge', type: 'dependency' },
    { id: 'r5', fromNodeId: 'five_year', toNodeId: 'collectivization', type: 'dependency' },
    { id: 'r6', fromNodeId: 'five_year', toNodeId: 'war', type: 'dependency' },
    { id: 'r7', fromNodeId: 'war', toNodeId: 'yalta', type: 'dependency' },
  ]
  map.views[0].relationIds = map.relations.map((r) => r.id)

  for (const view of [fillLayout(map, undefined, {}).views[0], relayoutView(map, 'root', 'vertical', {})]) {
    for (const node of view.nodes) {
      assert.equal((node.x - 66) % 327, 0)
    }
    const g3Nodes = ['five_year', 'collectivization', 'purge', 'war', 'yalta'].map(
      (id) => view.nodes.find((n) => n.nodeId === id)!,
    )
    const minY = Math.min(...g3Nodes.map((n) => n.y))
    assert.equal(g3Nodes.filter((n) => n.y === minY).length, 3)
    assert.equal(view.groups[0].x, 42)
    assert.equal(view.groups[1].x, 42)
    assert.equal(view.groups[0].width, 938)
    assert.equal(view.groups[1].width, 938)
  }
})

test('多分组跨段避让内列直穿与线段重合，消除首行空洞与参差框宽（截图2-3：一战结构）', () => {
  const map = emptyMap()
  map.nodes = [
    { id: 'rev', title: '第二次工业革命', summary: '', category: 'blue', icon: 'spark' },
    { id: 'imp', title: '帝国主义与殖民扩张', summary: '', category: 'terra', icon: 'grid' },
    { id: 'nat', title: '民族主义', summary: '', category: 'gold', icon: 'idea' },
    { id: 'mil', title: '军国主义与军备竞赛', summary: '', category: 'plum', icon: 'alert' },
    { id: 'bismarck', title: '俾斯麦体系与德国新路线', summary: '', category: 'blue', icon: 'book' },
    { id: 'alliance', title: '三国同盟', summary: '', category: 'terra', icon: 'link' },
    { id: 'entente', title: '三国协约', summary: '', category: 'sage', icon: 'link' },
    { id: 'bosnia', title: '波斯尼亚危机', summary: '', category: 'gold', icon: 'alert' },
    { id: 'morocco', title: '摩洛哥危机', summary: '', category: 'gold', icon: 'book' },
    { id: 'balkan_war', title: '巴尔干战争', summary: '', category: 'gold', icon: 'branch' },
    { id: 'powder', title: '巴尔干火药桶', summary: '', category: 'terra', icon: 'alert' },
    { id: 'sarajevo', title: '萨拉热窝事件', summary: '', category: 'plum', icon: 'book' },
    { id: 'july', title: '七月危机与宣战', summary: '', category: 'plum', icon: 'branch' },
  ]
  map.views[0].groups = [
    { id: 'g1', title: '1 根源与矛盾', number: '1', category: 'blue' },
    { id: 'g2', title: '2 联盟体系', number: '2', category: 'gold' },
    { id: 'g3', title: '3 危机与冲突', number: '3', category: 'gold' },
    { id: 'g4', title: '4 导火索', number: '4', category: 'plum' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'rev', groupId: 'g1' },
    { nodeId: 'imp', groupId: 'g1' },
    { nodeId: 'nat', groupId: 'g1' },
    { nodeId: 'mil', groupId: 'g1' },
    { nodeId: 'bismarck', groupId: 'g2' },
    { nodeId: 'alliance', groupId: 'g2' },
    { nodeId: 'entente', groupId: 'g2' },
    { nodeId: 'bosnia', groupId: 'g3' },
    { nodeId: 'morocco', groupId: 'g3' },
    { nodeId: 'balkan_war', groupId: 'g3' },
    { nodeId: 'powder', groupId: 'g3' },
    { nodeId: 'sarajevo', groupId: 'g4' },
    { nodeId: 'july', groupId: 'g4' },
  ]
  map.relations = [
    { id: 'r1', fromNodeId: 'rev', toNodeId: 'imp', type: 'dependency' },
    { id: 'r2', fromNodeId: 'bismarck', toNodeId: 'alliance', type: 'dependency' },
    { id: 'r3', fromNodeId: 'alliance', toNodeId: 'entente', type: 'dependency' },
    { id: 'r4', fromNodeId: 'bosnia', toNodeId: 'powder', type: 'dependency' },
    { id: 'r5', fromNodeId: 'morocco', toNodeId: 'powder', type: 'dependency' },
    { id: 'r6', fromNodeId: 'balkan_war', toNodeId: 'powder', type: 'dependency' },
    { id: 'r7', fromNodeId: 'sarajevo', toNodeId: 'july', type: 'dependency' },
    { id: 'r8', fromNodeId: 'imp', toNodeId: 'alliance', type: 'dependency' },
    { id: 'r9', fromNodeId: 'nat', toNodeId: 'powder', type: 'dependency' },
    { id: 'r10', fromNodeId: 'mil', toNodeId: 'july', type: 'dependency' },
    { id: 'r11', fromNodeId: 'alliance', toNodeId: 'morocco', type: 'dependency' },
    { id: 'r12', fromNodeId: 'powder', toNodeId: 'sarajevo', type: 'dependency' },
  ]
  map.views[0].relationIds = map.relations.map((r) => r.id)

  const view = fillLayout(map, undefined, {}).views[0]
  const byId = new Map(view.nodes.map((n) => [n.nodeId, n]))
  for (const node of view.nodes) {
    assert.equal((node.x - 66) % 327, 0)
  }
  const g1Nodes = ['rev', 'imp', 'nat', 'mil'].map((id) => byId.get(id)!)
  const g1TopY = Math.min(...g1Nodes.map((n) => n.y))
  assert.equal(g1Nodes.filter((n) => n.y === g1TopY).length, 3)

  // 中间内列 x=393 不允许任何纵向连线直穿他卡或同列纵向段叠线
  const interiorSegs: { yLo: number; yHi: number }[] = []
  for (const r of map.relations) {
    const a = byId.get(r.fromNodeId)!
    const b = byId.get(r.toNodeId)!
    if (a.x !== 393 || b.x !== 393) continue
    const yLo = Math.min(a.y, b.y) + 130
    const yHi = Math.max(a.y, b.y)
    const pierced = view.nodes.some(
      (n) => n.nodeId !== a.nodeId && n.nodeId !== b.nodeId && n.x === 393 && n.y >= yLo && n.y < yHi,
    )
    assert.equal(pierced, false)
    interiorSegs.push({ yLo, yHi })
  }
  for (let i = 0; i < interiorSegs.length; i++) {
    for (let j = i + 1; j < interiorSegs.length; j++) {
      assert.equal(
        Math.min(interiorSegs[i].yHi, interiorSegs[j].yHi) - Math.max(interiorSegs[i].yLo, interiorSegs[j].yLo) > 10,
        false,
      )
    }
  }

  for (const g of view.groups) {
    assert.equal(g.x, 42)
    assert.equal(g.width, 938)
  }

  assert.deepEqual(relayoutView(map, 'root', 'grid', {}), { ...view, mode: 'vertical' })
})

function sampleCurvePoints(d: string, steps = 40): { x: number; y: number }[] {
  const nums = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number)
  const pts: { x: number; y: number }[] = []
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

function countCurveCardPiercings(
  rects: Record<string, { x: number; y: number; width: number; height: number }>,
  relations: { id: string; fromNodeId: string; toNodeId: string; type: string }[],
  groups?: readonly { x: number; y: number; width: number; height: number }[],
): number {
  const conn = createConnections(rects, relations, undefined, groups ? { groups } : undefined)
  let total = 0
  for (const seg of conn.segments) {
    if (seg.self) continue
    const pts = sampleCurvePoints(seg.d, 40)
    for (const [id, r] of Object.entries(rects)) {
      if (id === seg.relation.fromNodeId || id === seg.relation.toNodeId) continue
      const x0 = r.x + 4
      const y0 = r.y + 4
      const x1 = r.x + r.width - 4
      const y1 = r.y + r.height - 4
      if (pts.some((p) => p.x > x0 && p.x < x1 && p.y > y0 && p.y < y1)) {
        total++
      }
    }
  }
  return total
}

test('014 SC-001 极端变高卡片（86–260px）实高零重叠与零高度错位纵向穿卡', () => {
  const map = emptyMap()
  const ids = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'b4', 'c1', 'c2', 'c3']
  map.nodes = ids.map((id) => ({ id, title: id, summary: '', category: 'blue', icon: 'book' }))
  map.views[0].groups = [
    { id: 'g1', title: '组一', number: '1', category: 'blue' },
    { id: 'g2', title: '组二', number: '2', category: 'sage' },
    { id: 'g3', title: '组三', number: '3', category: 'gold' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'a1', groupId: 'g1' }, { nodeId: 'a2', groupId: 'g1' }, { nodeId: 'a3', groupId: 'g1' }, { nodeId: 'a4', groupId: 'g1' },
    { nodeId: 'b1', groupId: 'g2' }, { nodeId: 'b2', groupId: 'g2' }, { nodeId: 'b3', groupId: 'g2' }, { nodeId: 'b4', groupId: 'g2' },
    { nodeId: 'c1', groupId: 'g3' }, { nodeId: 'c2', groupId: 'g3' }, { nodeId: 'c3', groupId: 'g3' },
  ]
  map.relations = [
    { id: 'r1', fromNodeId: 'a1', toNodeId: 'a2', type: 'dependency' },
    { id: 'r2', fromNodeId: 'a2', toNodeId: 'a3', type: 'dependency' },
    { id: 'r3', fromNodeId: 'a3', toNodeId: 'a4', type: 'dependency' },
    { id: 'r4', fromNodeId: 'a4', toNodeId: 'b1', type: 'dependency' },
    { id: 'r5', fromNodeId: 'a1', toNodeId: 'b2', type: 'dependency' },
    { id: 'r6', fromNodeId: 'b1', toNodeId: 'b2', type: 'dependency' },
    { id: 'r7', fromNodeId: 'b2', toNodeId: 'b3', type: 'dependency' },
    { id: 'r8', fromNodeId: 'b3', toNodeId: 'b4', type: 'dependency' },
    { id: 'r9', fromNodeId: 'b4', toNodeId: 'c1', type: 'dependency' },
    { id: 'r10', fromNodeId: 'b2', toNodeId: 'c2', type: 'dependency' },
    { id: 'r11', fromNodeId: 'c1', toNodeId: 'c2', type: 'dependency' },
    { id: 'r12', fromNodeId: 'c2', toNodeId: 'c3', type: 'dependency' },
  ]
  map.views[0].relationIds = map.relations.map((r) => r.id)
  const heights: Record<string, number> = {
    'root/a1': 260, 'root/a2': 86, 'root/a3': 180, 'root/a4': 92,
    'root/b1': 90, 'root/b2': 250, 'root/b3': 88, 'root/b4': 230,
    'root/c1': 240, 'root/c2': 86, 'root/c3': 170,
  }

  for (const view of [fillLayout(map, undefined, heights).views[0], relayoutView(map, 'root', 'vertical', heights)]) {
    // 实高物理零重叠
    for (let i = 0; i < view.nodes.length; i++) {
      for (let j = i + 1; j < view.nodes.length; j++) {
        const a = view.nodes[i]
        const b = view.nodes[j]
        const ha = nodeHeight(heights, 'root', a.nodeId)
        const hb = nodeHeight(heights, 'root', b.nodeId)
        assert.equal(a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + hb && a.y + ha > b.y, false)
      }
    }
    // 每个分组按真实高度完整包裹全部组内卡片
    for (const occ of map.views[0].occurrences) {
      const n = view.nodes.find((item) => item.nodeId === occ.nodeId)!
      const g = view.groups.find((item) => item.groupId === occ.groupId)!
      const h = nodeHeight(heights, 'root', n.nodeId)
      assert.ok(n.x >= g.x - 1e-6 && n.x + n.width <= g.x + g.width + 1e-6)
      assert.ok(n.y >= g.y + 40)
      assert.ok(n.y + h <= g.y + g.height + 1e-6)
    }
    // 不出现非拱桥同列高度错位纵向穿卡
    const rects = Object.fromEntries(
      view.nodes.map((n) => [n.nodeId, { x: n.x, y: n.y, width: n.width, height: nodeHeight(heights, 'root', n.nodeId) }]),
    )
    const conn = createConnections(rects, map.relations, undefined, { groups: view.groups })
    for (const seg of conn.segments) {
      if (seg.source.side !== 'bottom' || seg.target.side !== 'top') continue
      const pts = sampleCurvePoints(seg.d, 40)
      for (const [id, r] of Object.entries(rects)) {
        if (id === seg.relation.fromNodeId || id === seg.relation.toNodeId) continue
        assert.equal(
          pts.some((p) => p.x > r.x + 4 && p.x < r.x + r.width - 4 && p.y > r.y + 4 && p.y < r.y + r.height - 4),
          false,
          `纵向连线 ${seg.relation.id} 不应穿透卡片 ${id}`,
        )
      }
    }
  }
})

function groupedLayoutMap() {
  const map = singleViewMap(['a', 'b', 'c', 'd'])
  map.views[0].groups = [
    { id: 'g1', title: '组一', number: '1', category: 'blue' },
    { id: 'g2', title: '组二', number: '2', category: 'sage' },
  ]
  map.views[0].occurrences = map.nodes.map((n, i) => ({ nodeId: n.id, groupId: i < 2 ? 'g1' : 'g2' }))
  return map
}

test('无固定节点时，历史模式主动整理与 AI 省略视图都按实高纵排，组距 48px', () => {
  const map = groupedLayoutMap()
  const heights = { 'root/a': 315, 'root/d': 245 }
  const current = relayoutView(map, 'root', 'vertical', {})
  current.mode = 'grid'
  current.nodes[0].x = -500
  current.groups[1].y = current.groups[0].y
  const expected = relayoutView(map, 'root', 'vertical', heights)
  assert.deepEqual(availableModes(map.views[0]), ['vertical'])
  assert.equal(expected.mode, 'vertical')
  for (const mode of ['grid', 'columns'] as const)
    assert.deepEqual(relayoutView(map, 'root', mode, heights), expected)
  assert.deepEqual(organizeViewLayout(map, current, 'root', heights), expected)
  assert.deepEqual(organizeViewLayout(map, undefined, 'root', heights), expected)
  const rebuilt = fillLayout(map, { schemaVersion: 2, mapId: map.id, views: [] }, heights).views[0]
  assert.deepEqual(rebuilt, expected)
  const [first, second] = rebuilt.groups
  assert.equal(first.x, second.x)
  assert.equal(second.y - first.y - first.height, 48)
  assert.ok(first.y + first.height >= rebuilt.nodes[0].y + heights['root/a'])
  assert.ok(second.y + second.height >= rebuilt.nodes[3].y + heights['root/d'])
})

test('部分固定时，整理和 AI 仅留固定节点的空组框标记均重建组框且不移动固定节点', () => {
  const map = groupedLayoutMap()
  const heights = { 'root/a': 310, 'root/c': 255 }
  const current = relayoutView(map, 'root', 'vertical', {})
  current.mode = 'grid'
  const pinned = { ...current.nodes[0], x: -275, y: 170, width: 265, manual: true }
  current.nodes[0] = { ...pinned }
  current.nodes[1].x = 2000
  const organized = organizeViewLayout(map, current, 'root', heights)
  const marker = { viewId: 'root', mode: 'vertical' as const, nodes: [{ ...pinned }], groups: [] }
  const rebuilt = fillLayout(map, { schemaVersion: 2, mapId: map.id, views: [marker] }, heights).views[0]
  assert.deepEqual(rebuilt, organized)
  assert.equal(rebuilt.mode, 'vertical')
  assert.deepEqual(rebuilt.nodes.map(n => n.nodeId), ['a', 'b', 'c', 'd'])
  assert.deepEqual(rebuilt.nodes.filter(n => n.manual), [pinned])
  assert.notEqual(rebuilt.nodes[1].x, 2000)
  assert.deepEqual(rebuilt.groups.map(g => g.groupId), ['g1', 'g2'])
  const [first, second] = rebuilt.groups
  assert.equal(second.y - first.y - first.height, 48)
  for (const [i, n] of rebuilt.nodes.entries()) {
    const box = i < 2 ? first : second
    assert.ok(box.x <= n.x && box.x + box.width >= n.x + n.width)
    assert.ok(box.y <= n.y && box.y + box.height >= n.y + nodeHeight(heights, 'root', n.nodeId))
  }
})

test('全固定视图缺少组框时按实高补框，保留所有坐标与宽度，兼容 v1 无 mode', () => {
  const map = groupedLayoutMap()
  const heights = { 'root/a': 275, 'root/c': 300 }
  const base = relayoutView(map, 'root', 'vertical', heights)
  const nodes = base.nodes.map(n => ({ ...n, x: n.x - 80, manual: true }))
  const marker = { viewId: 'root', nodes: structuredClone(nodes), groups: [] }
  const organized = organizeViewLayout(map, marker, 'root', heights)
  assert.equal(organized.mode, 'vertical')
  assert.deepEqual(organized.nodes, nodes)
  assert.deepEqual(organized.groups, base.groups.map(g => ({ ...g, x: g.x - 80 })))
  const rebuilt = fillLayout(map, { schemaVersion: 1, mapId: map.id, views: [marker] }, heights).views[0]
  assert.deepEqual(rebuilt, { ...marker, nodes, groups: organized.groups })
  assert.deepEqual(organizeViewLayout(map, organized, 'root', heights), organized)
})

test('014 SC-002 组内闭环与跨分组长回边确定性收敛，回边端点优先对齐最外侧边界列', () => {
  const map = emptyMap()
  const ids = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'c1', 'c2', 'c3']
  map.nodes = ids.map((id) => ({ id, title: id, summary: '', category: 'blue', icon: 'book' }))
  map.views[0].groups = [
    { id: 'g1', title: '起点组', number: '1', category: 'blue' },
    { id: 'g2', title: '闭环组', number: '2', category: 'terra' },
    { id: 'g3', title: '终点组', number: '3', category: 'plum' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'a1', groupId: 'g1' }, { nodeId: 'a2', groupId: 'g1' }, { nodeId: 'a3', groupId: 'g1' },
    { nodeId: 'b1', groupId: 'g2' }, { nodeId: 'b2', groupId: 'g2' }, { nodeId: 'b3', groupId: 'g2' },
    { nodeId: 'c1', groupId: 'g3' }, { nodeId: 'c2', groupId: 'g3' }, { nodeId: 'c3', groupId: 'g3' },
  ]
  map.relations = [
    { id: 'a12', fromNodeId: 'a1', toNodeId: 'a2', type: 'dependency' },
    { id: 'a23', fromNodeId: 'a2', toNodeId: 'a3', type: 'dependency' },
    // 组内 3 节点闭环 + 2-cycle 双向补充边
    { id: 'b12', fromNodeId: 'b1', toNodeId: 'b2', type: 'dependency' },
    { id: 'b21', fromNodeId: 'b2', toNodeId: 'b1', type: 'supplement' },
    { id: 'b23', fromNodeId: 'b2', toNodeId: 'b3', type: 'dependency' },
    { id: 'b31', fromNodeId: 'b3', toNodeId: 'b1', type: 'dependency' },
    // 跨组主链路 + 跨多分组长反馈回边 c3 -> a1
    { id: 'ab', fromNodeId: 'a2', toNodeId: 'b1', type: 'dependency' },
    { id: 'bc', fromNodeId: 'b3', toNodeId: 'c1', type: 'dependency' },
    { id: 'c12', fromNodeId: 'c1', toNodeId: 'c2', type: 'dependency' },
    { id: 'c23', fromNodeId: 'c2', toNodeId: 'c3', type: 'dependency' },
    { id: 'feedback', fromNodeId: 'c3', toNodeId: 'a1', type: 'dependency' },
  ]
  map.views[0].relationIds = map.relations.map((r) => r.id)

  const first = relayoutView(map, 'root', 'vertical', {})
  for (let i = 0; i < 9; i++) {
    assert.deepEqual(relayoutView(map, 'root', 'vertical', {}), first)
  }
  const byId = new Map(first.nodes.map((n) => [n.nodeId, n]))
  const xs = first.nodes.map((n) => n.x)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  // 跨组长反馈回边两端对齐最外侧边界列，避免穿心经过中间分组
  assert.equal(byId.get('c3')!.x, byId.get('a1')!.x)
  assert.ok(byId.get('a1')!.x === minX || byId.get('a1')!.x === maxX, '跨组回边端点应落于最外侧边界列')
  // 组内闭环入口不被倒置在下方
  assert.ok(byId.get('b1')!.y <= byId.get('b3')!.y)
})

test('014 SC-005 历史 grid 部分布局在邻居拖出组框后就近补位，原组框和旧位置零漂移', () => {
  const map = emptyMap()
  map.nodes = [
    { id: 'n1', title: 'N1', summary: '', category: 'blue', icon: 'book' },
    { id: 'n2', title: 'N2', summary: '', category: 'blue', icon: 'book' },
    { id: 'n3', title: 'N3', summary: '', category: 'blue', icon: 'book' },
  ]
  map.views[0].groups = [{ id: 'g1', title: '组一', number: '1', category: 'blue' }]
  map.views[0].occurrences = [
    { nodeId: 'n1', groupId: 'g1' },
    { nodeId: 'n2', groupId: 'g1' },
    { nodeId: 'n3', groupId: 'g1' },
  ]
  const base = fillLayout(map, { schemaVersion: 2, mapId: map.id, views: [] }, {})
  base.views[0].mode = 'grid'
  const oldGroup = { ...base.views[0].groups[0] }
  // 将 n3 手动拖出分组框右侧远端，腾出框内第 3 列空槽
  base.views[0].nodes = base.views[0].nodes.map((n) =>
    n.nodeId === 'n3' ? { ...n, x: oldGroup.x + oldGroup.width + 260, y: oldGroup.y + 40, manual: true } : n,
  )
  const originalNodes = structuredClone(base.views[0].nodes)

  // 新增同组节点 n4 并仅与已脱框的 n3 相连
  map.nodes.push({ id: 'n4', title: 'N4', summary: '', category: 'sage', icon: 'spark' })
  map.views[0].occurrences.push({ nodeId: 'n4', groupId: 'g1' })
  map.relations.push({ id: 'e34', fromNodeId: 'n3', toNodeId: 'n4', type: 'dependency' })
  map.views[0].relationIds.push('e34')

  const next = fillLayout(map, base, {})
  const view = next.views[0]
  assert.equal(view.mode, 'grid')
  assert.deepEqual(view.groups[0], oldGroup)
  assert.deepEqual(view.nodes.filter(n => n.nodeId !== 'n4'), originalNodes)
  const placedN4 = view.nodes.find((n) => n.nodeId === 'n4')!
  assert.ok(
    placedN4.x >= oldGroup.x &&
      placedN4.x + placedN4.width <= oldGroup.x + oldGroup.width &&
      placedN4.y >= oldGroup.y &&
      placedN4.y + 130 <= oldGroup.y + oldGroup.height,
    `新增同组节点 (${placedN4.x}, ${placedN4.y}) 应落回分组框内`,
  )
})

test('014 SC-005 relayoutViewPartial 局部整理保留锁定节点与他组零位移且全图零重叠', () => {
  const map = emptyMap()
  const ids = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3']
  map.nodes = ids.map((id) => ({ id, title: id, summary: '', category: 'blue', icon: 'book' }))
  map.views[0].groups = [
    { id: 'g1', title: '组一', number: '1', category: 'blue' },
    { id: 'g2', title: '组二', number: '2', category: 'sage' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'a1', groupId: 'g1' }, { nodeId: 'a2', groupId: 'g1' }, { nodeId: 'a3', groupId: 'g1' }, { nodeId: 'a4', groupId: 'g1' },
    { nodeId: 'b1', groupId: 'g2' }, { nodeId: 'b2', groupId: 'g2' }, { nodeId: 'b3', groupId: 'g2' },
  ]
  map.relations = [
    { id: 'r1', fromNodeId: 'a1', toNodeId: 'a2', type: 'dependency' },
    { id: 'r2', fromNodeId: 'a2', toNodeId: 'a3', type: 'dependency' },
    { id: 'r3', fromNodeId: 'a3', toNodeId: 'a4', type: 'dependency' },
    { id: 'r4', fromNodeId: 'a4', toNodeId: 'b1', type: 'dependency' },
    { id: 'r5', fromNodeId: 'b1', toNodeId: 'b2', type: 'dependency' },
    { id: 'r6', fromNodeId: 'b2', toNodeId: 'b3', type: 'dependency' },
  ]
  map.views[0].relationIds = map.relations.map((r) => r.id)

  const base = relayoutView(map, 'root', 'vertical', {})
  // 构造偏离网格的 manual: true 锁定节点，并打乱未锁定节点
  const current = {
    ...base,
    nodes: base.nodes.map((n) => {
      if (n.nodeId === 'a1') return { ...n, x: 185, y: 145, manual: true }
      if (n.nodeId === 'b1') return { ...n, x: 430, y: base.groups[1].y + 80, manual: true }
      return { ...n }
    }),
  }
  const pinnedA1 = { ...current.nodes.find((n) => n.nodeId === 'a1')! }
  const pinnedB1 = { ...current.nodes.find((n) => n.nodeId === 'b1')! }

  // 1) scope: 'unlocked'
  const tidied = relayoutViewPartial(map, current, {}, { scope: 'unlocked' })
  assert.deepEqual(tidied.nodes.find((n) => n.nodeId === 'a1'), pinnedA1)
  assert.deepEqual(tidied.nodes.find((n) => n.nodeId === 'b1'), pinnedB1)
  assert.deepEqual(tidied.groups, current.groups)
  for (let i = 0; i < tidied.nodes.length; i++) {
    for (let j = i + 1; j < tidied.nodes.length; j++) {
      const a = tidied.nodes[i]
      const b = tidied.nodes[j]
      assert.equal(a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + 130 && a.y + 130 > b.y, false)
    }
  }

  // 2) 全锁定边界原样返回
  const allLocked = { ...current, nodes: current.nodes.map((n) => ({ ...n, manual: true })) }
  assert.deepEqual(relayoutViewPartial(map, allLocked, {}, { scope: 'unlocked' }), allLocked)

  // 3) scope: { groupId: 'g1' } 保持 g2 节点与全部组框零位移
  const g1Only = relayoutViewPartial(map, current, {}, { scope: { groupId: 'g1' } })
  assert.deepEqual(g1Only.nodes.find(n => n.nodeId === 'a1'), pinnedA1)
  for (const id of ['b1', 'b2', 'b3']) {
    assert.deepEqual(g1Only.nodes.find((n) => n.nodeId === id), current.nodes.find((n) => n.nodeId === id))
  }
  assert.deepEqual(g1Only.groups, current.groups)
  const g1Ids = new Set(['a1', 'a2', 'a3', 'a4'])
  for (let i = 0; i < g1Only.nodes.length; i++) {
    for (let j = i + 1; j < g1Only.nodes.length; j++) {
      const a = g1Only.nodes[i]
      const b = g1Only.nodes[j]
      if (!g1Ids.has(a.nodeId) && !g1Ids.has(b.nodeId)) continue
      assert.equal(a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + 130 && a.y + 130 > b.y, false)
    }
  }

  // 4) refitTargetGroup: true 仅紧凑重算目标组框，保持他组零位移
  const g1Refit = relayoutViewPartial(map, current, {}, { scope: { groupId: 'g1' }, refitTargetGroup: true })
  assert.deepEqual(g1Refit.nodes.find(n => n.nodeId === 'a1'), pinnedA1)
  assert.deepEqual(g1Refit.groups[1], current.groups[1])
  for (const id of ['b1', 'b2', 'b3']) {
    assert.deepEqual(g1Refit.nodes.find((n) => n.nodeId === id), current.nodes.find((n) => n.nodeId === id))
  }
  for (const id of ['a1', 'a2', 'a3', 'a4']) {
    const n = g1Refit.nodes.find((item) => item.nodeId === id)!
    assert.ok(n.x >= g1Refit.groups[0].x && n.x + n.width <= g1Refit.groups[0].x + g1Refit.groups[0].width)
    assert.ok(n.y >= g1Refit.groups[0].y && n.y + 130 <= g1Refit.groups[0].y + g1Refit.groups[0].height)
  }
})

test('014 SC-006/SC-007 20 节点满载重排瞬时完成且 10 次结果 100% 一致', () => {
  const big = emptyMap()
  big.nodes = Array.from({ length: 20 }, (_, i) => ({
    id: `n${i}`, title: `N${i}`, summary: '', category: 'blue', icon: 'book',
  }))
  big.views[0].groups = [
    { id: 'g1', title: '组1', number: '1', category: 'blue' },
    { id: 'g2', title: '组2', number: '2', category: 'sage' },
    { id: 'g3', title: '组3', number: '3', category: 'gold' },
    { id: 'g4', title: '组4', number: '4', category: 'plum' },
  ]
  big.views[0].occurrences = big.nodes.map((n, i) => ({
    nodeId: n.id,
    groupId: `g${Math.min(4, Math.floor(i / 5) + 1)}`,
  }))
  big.relations = Array.from({ length: 32 }, (_, i) => ({
    id: `e${i}`,
    fromNodeId: `n${i % 20}`,
    toNodeId: `n${(i * 5 + 3) % 20}`,
    type: i % 4 === 0 ? 'supplement' : 'dependency',
  }))
  big.views[0].relationIds = big.relations.map((r) => r.id)
  const heights = Object.fromEntries(big.nodes.map((n, i) => [`root/${n.id}`, 90 + (i % 4) * 45]))

  for (const mode of availableModes(big.views[0])) {
    const started = performance.now()
    const baseline = relayoutView(big, 'root', mode, heights)
    const elapsed = performance.now() - started
    assert.ok(elapsed < 500, `${mode} 20 节点重排耗时 ${elapsed.toFixed(1)}ms 过高`)
    for (let run = 0; run < 9; run++) {
      assert.deepEqual(relayoutView(big, 'root', mode, heights), baseline)
    }
  }
})

test('点击节点与关系胶囊：双层舒适区、相连节点出屏必拉回及超大跨度优先保近邻', () => {
  const map = emptyMap()
  map.nodes = ['left', 'mid', 'right', 'low', 'far'].map((id) => ({
    id, title: id, summary: '', category: 'blue', icon: 'book',
  }))
  map.relations = [
    { id: 'r1', fromNodeId: 'mid', toNodeId: 'right', type: 'dependency' },
    { id: 'r2', fromNodeId: 'left', toNodeId: 'far', type: 'dependency' },
  ]
  map.views[0].occurrences = map.nodes.map((n) => ({ nodeId: n.id }))
  map.views[0].relationIds = ['r1', 'r2']
  const heights = {
    'root/left': 120,
    'root/mid': 120,
    'root/right': 120,
    'root/low': 120,
    'root/far': 120,
  }
  const viewLayout = {
    viewId: 'root',
    mode: 'vertical' as const,
    nodes: [
      { nodeId: 'left', x: 0, y: 200, width: 236, manual: false },
      { nodeId: 'mid', x: 320, y: 200, width: 236, manual: false },
      { nodeId: 'right', x: 620, y: 200, width: 236, manual: false },
      { nodeId: 'low', x: 320, y: 360, width: 236, manual: false },
      { nodeId: 'far', x: 1600, y: 200, width: 236, manual: false },
    ],
    groups: [],
  }
  const layout = { schemaVersion: 2 as const, mapId: map.id, views: [viewLayout] }
  const viewport = { width: 1000, height: 600 }
  const inspectorWidth = 320 // visibleWidth = 680，usableHeight = 536
  const current = { x: 100, y: 40, zoom: 0.8 }
  const reading = { ...initialReading('workspace-a', 's1', map), cameras: { root: current } }

  // 1) low 无直连节点，落在大舒适区且落在内层小舒适区容差内，应完全不动
  const centeredLow = { x: 0, y: 40, zoom: 0.8 }
  const stayReading = focusNodeReading(
    { ...reading, cameras: { root: centeredLow } },
    'root',
    'low',
    layout,
    heights,
    viewport,
    inspectorWidth,
    map,
  )
  assert.deepEqual(stayReading.cameras.root, centeredLow)
  assert.equal(stayReading.selectedNodeId, 'low')
  assert.equal(stayReading.detailHidden, false)

  // 2) mid 在水平舒适区内，但直接相连的 right 被右侧详情栏遮挡；应拉入可见区且垂直不跳动
  const shiftedMid = focusNodeReading(reading, 'root', 'mid', layout, heights, viewport, inspectorWidth, map).cameras.root!
  assert.equal(shiftedMid.zoom, 0.8)
  assert.equal(shiftedMid.y, current.y)
  const midCenterX = shiftedMid.x + (320 + 118) * 0.8
  const rightEdgeX = shiftedMid.x + (620 + 236) * 0.8
  assert.ok(midCenterX >= 170 - 1e-6 && midCenterX <= 510 + 1e-6, '主节点 mid 必须位于水平舒适区内')
  assert.ok(rightEdgeX <= 680 - 16 + 1e-6, '直接相连节点 right 不应被右侧详情栏遮挡')
  // 幂等性：再次点击 mid 不应二次移动
  const secondMid = focusNodeReading(
    { ...reading, cameras: { root: shiftedMid } },
    'root',
    'mid',
    layout,
    heights,
    viewport,
    inspectorWidth,
    map,
  ).cameras.root!
  assert.deepEqual(secondMid, shiftedMid)

  // 3) 两节点总宽 756 * 0.8 = 604.8（放得进安全区 648，但要求主节点略靠左于 25% 线）；
  // 主节点原在舒适区、右邻居在屏外，仍必须移动把右邻居完整拉进可见安全区。
  const tightPairLayout = {
    viewId: 'root',
    mode: 'vertical' as const,
    nodes: [
      { nodeId: 'p', x: 0, y: 200, width: 236, manual: false },
      { nodeId: 'n1', x: 520, y: 200, width: 236, manual: false },
    ],
    groups: [],
  }
  const shiftedTight = focusNodeCamera({ x: 180, y: 40, zoom: 0.8 }, tightPairLayout, {}, viewport, inspectorWidth, 'p', ['n1'])!
  assert.ok(shiftedTight.x + 0 * 0.8 >= 16 - 1e-6, '主节点 p 应保持在安全可视区内')
  assert.ok(shiftedTight.x + (520 + 236) * 0.8 <= 680 - 16 + 1e-6, '放得进画布的相连节点 n1 必须完整拉进安全可视区')

  // 4) 超大跨度（主节点连着极远左侧节点，同时右侧有近邻被遮挡）：
  // 即使主节点已经在舒适区，也必须向右侧近邻方向移动，同时硬保主节点在舒适区内且再次点击幂等。
  const mixedSpanLayout = {
    viewId: 'root',
    mode: 'vertical' as const,
    nodes: [
      { nodeId: 'farLeft', x: -1200, y: 200, width: 236, manual: false },
      { nodeId: 'p', x: 400, y: 200, width: 236, manual: false },
      { nodeId: 'nearRight', x: 700, y: 200, width: 236, manual: false },
    ],
    groups: [],
  }
  const startMixed = { x: 60, y: 40, zoom: 0.8 } // p 中心在 60 + 518*0.8 = 474.4（在舒适区内），nearRight 右边 60 + 936*0.8 = 808.8（在屏外）
  const shiftedMixed = focusNodeCamera(startMixed, mixedSpanLayout, {}, viewport, inspectorWidth, 'p', ['farLeft', 'nearRight'])!
  const pCenterMixed = shiftedMixed.x + (400 + 118) * 0.8
  assert.ok(shiftedMixed.x < startMixed.x, '主节点在舒适区但近邻在右侧屏外时应向左平移露出近邻')
  assert.ok(pCenterMixed >= 170 - 1e-6 && pCenterMixed <= 510 + 1e-6, '邻域装不下时必须硬保点击节点在舒适区内')
  assert.deepEqual(
    focusNodeCamera(shiftedMixed, mixedSpanLayout, {}, viewport, inspectorWidth, 'p', ['farLeft', 'nearRight']),
    shiftedMixed,
  )

  // 5) 远处堆叠大量无关节点时，不应把主节点与直接相连节点挤出可见安全区
  const crowdedLayout = {
    viewId: 'root',
    mode: 'vertical' as const,
    nodes: [
      { nodeId: 'a', x: 0, y: 200, width: 236, manual: false },
      { nodeId: 'b', x: 300, y: 200, width: 236, manual: false },
      ...Array.from({ length: 10 }, (_, i) => ({
        nodeId: `other-${i}`,
        x: 2400 + i * 260,
        y: 200,
        width: 236,
        manual: false,
      })),
    ],
    groups: [],
  }
  const shiftedCrowded = focusNodeCamera({ x: -500, y: 40, zoom: 0.8 }, crowdedLayout, {}, viewport, inspectorWidth, 'a', ['b'])!
  const aLeft = shiftedCrowded.x + 0 * 0.8
  const aCenter = shiftedCrowded.x + 118 * 0.8
  const bRight = shiftedCrowded.x + (300 + 236) * 0.8
  assert.ok(aCenter >= 170 - 1e-6 && aCenter <= 510 + 1e-6, '主节点 a 必须留在水平舒适区内')
  assert.ok(aLeft >= 16 - 1e-6 && bRight <= 680 - 16 + 1e-6, '主节点与直接相连节点 b 均不应被远处无关节点挤出画布')
})

test('左下角适配（fitCameraForView）在右侧详情面板展开与拉宽时居中于左侧可视画布', () => {
  const map = emptyMap()
  map.nodes = ['a', 'b', 'c', 'd'].map((id) => ({
    id, title: id, summary: '', category: 'blue', icon: 'book',
  }))
  map.views[0].occurrences = map.nodes.map((n) => ({ nodeId: n.id }))
  const viewLayout = {
    viewId: 'root',
    mode: 'grid' as const,
    nodes: [
      { nodeId: 'a', x: 0, y: 0, width: 236, manual: false },
      { nodeId: 'b', x: 320, y: 0, width: 236, manual: false },
      { nodeId: 'c', x: 640, y: 0, width: 236, manual: false },
      { nodeId: 'd', x: 960, y: 0, width: 236, manual: false },
    ],
    groups: [],
  }
  const viewport = { width: 1000, height: 600 }
  const bounds = viewBounds(viewLayout, {})

  const fitFull = fitCameraForView(viewLayout, {}, viewport, 'all', 0)
  const fitOpen = fitCameraForView(viewLayout, {}, viewport, 'all', 336) // 320px 面板 + 16px 右边距 -> 可视宽 664
  const fitWide = fitCameraForView(viewLayout, {}, viewport, 'all', 516) // 500px 面板 + 16px 右边距 -> 可视宽 484

  assert.ok(fitOpen.zoom < fitFull.zoom, '详情面板展开时适配缩放应同步收窄避免遮挡')
  assert.ok(fitWide.zoom < fitOpen.zoom, '详情面板拉宽时适配缩放应进一步收敛')

  const openLeft = fitOpen.x + bounds.x * fitOpen.zoom
  const openRight = fitOpen.x + (bounds.x + bounds.width) * fitOpen.zoom
  assert.ok(openLeft >= 16 - 1e-6 && openRight <= 664 - 16 + 1e-6, '展开面板时全图应完整落在面板左侧可视区内')
  assert.ok(Math.abs((openLeft + openRight) / 2 - 332) < 1e-6, '展开面板时全图应水平居中于面板左侧可视区中心')

  const wideLeft = fitWide.x + bounds.x * fitWide.zoom
  const wideRight = fitWide.x + (bounds.x + bounds.width) * fitWide.zoom
  assert.ok(wideLeft >= 16 - 1e-6 && wideRight <= 484 - 16 + 1e-6, '拉宽面板时全图仍应完整落在左侧可视区内')
  assert.ok(Math.abs((wideLeft + wideRight) / 2 - 242) < 1e-6, '拉宽面板时应居中于新的左侧可视区中心')

  // 极窄视口扣除面板后不足 180px 时回退按全宽适配
  const narrow = { width: 420, height: 600 }
  assert.deepEqual(
    fitCameraForView(viewLayout, {}, narrow, 'all', 336),
    fitCameraForView(viewLayout, {}, narrow, 'all', 0),
  )
})
