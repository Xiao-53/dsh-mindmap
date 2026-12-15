import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  migrateLegacyLayout,
  migrateLegacyLibrary,
  migrateLegacyMarkdown,
  normalizeLegacyPlotJson,
  planLegacyMapMigration,
} from '../../src/shared/legacy-migrate.ts'
import { isValidNormalizedPlot, parsePlotData } from '../../src/shared/note-visual.ts'
import { fillLayout } from '../../src/shared/layout.ts'
import { emptyMap, sampleMap } from '../support/maps.ts'

test('旧版及非严格 dsh-plot 图块自动归一化为 version 1 规范格式，高版本与坏数据不误转化', () => {
  // 1) 缺 version/id、顶层 formula、xDomain、尾随逗号
  const rawFn = `{
    "type": "fn",
    "name": "抛物线",
    "formula": "x^2 + 1",
    "xDomain": [-4, 4],
  }`
  const parsedFn = parsePlotData(rawFn)
  assert.equal(parsedFn.error, undefined)
  assert.equal(parsedFn.data?.kind, 'function')
  assert.equal(parsedFn.data?.title, '抛物线')
  assert.deepEqual(parsedFn.data?.kind === 'function' ? parsedFn.data.xRange : [], [-4, 4])
  assert.ok(parsedFn.id?.startsWith('plot-'))

  // 2) column 别名 + labels/data 别名
  const parsedBar = parsePlotData(JSON.stringify({
    kind: 'column',
    id: 'my bar!',
    labels: ['一月', '二月'],
    series: [{ name: '销量', data: [12, 18] }],
  }))
  assert.equal(parsedBar.error, undefined)
  assert.equal(parsedBar.data?.kind, 'bar')
  assert.equal(parsedBar.id, 'my-bar')

  // 3) scatter 对象坐标 {x,y} + ring 别名 + slices
  const parsedScatter = parsePlotData(JSON.stringify({
    kind: 'points',
    id: 'sc',
    series: [{ name: '样本', data: [{ x: 1, y: 2 }, { x: 3, y: 5 }] }],
  }))
  assert.equal(parsedScatter.error, undefined)
  assert.equal(parsedScatter.data?.kind, 'scatter')
  assert.deepEqual(parsedScatter.data?.kind === 'scatter' ? parsedScatter.data.series[0].points : [], [[1, 2], [3, 5]])

  const parsedDonut = parsePlotData(JSON.stringify({
    kind: 'ring',
    id: 'dn',
    slices: [{ name: 'A', count: 30 }, { name: 'B', count: 70 }],
  }))
  assert.equal(parsedDonut.error, undefined)
  assert.equal(parsedDonut.data?.kind, 'donut')

  // 4) 明确高版本不强降级，未知垃圾字符串报错
  assert.ok(parsePlotData(JSON.stringify({ version: 2, id: 'future', kind: 'function', series: [{ expression: 'x' }] })).error)
  assert.equal(normalizeLegacyPlotJson('not json at all'), undefined)
  assert.ok(parsePlotData('not json at all').error)
})

test('migrateLegacyMarkdown 自动修复旧图片链接与旧 dsh-plot 围栏，且不影响正常内容和损坏块', () => {
  const imgUuid = '12345678-1234-1234-1234-123456789abc'
  const input = [
    '## 说明',
    `旧图片：[图片](../assets/${imgUuid}.image.json)`,
    '普通链接：[文档](https://example.com)',
    '',
    '```dsh-plot',
    '{"type":"ring","id":"legacy-ring","data":[{"name":"计算","value":60},{"name":"通信","value":40}]}',
    '```',
    '',
    '```dsh-plot',
    '{"broken": true}',
    '```',
    '',
    '```dsh-svg id="keep-svg" title="保留矢量图"',
    '<svg viewBox="0 0 80 40">',
    '',
    '  <rect x="2" y="2" width="76" height="36" fill="var(--atlas-surface-alt)"/>',
    '</svg>',
    '```',
  ].join('\n')

  const first = migrateLegacyMarkdown(input, isValidNormalizedPlot)
  assert.equal(first.changed, true)
  assert.ok(first.markdown.includes(`![图片](../assets/${imgUuid}.image.json)`))
  assert.ok(first.markdown.includes('[文档](https://example.com)'))
  assert.ok(first.markdown.includes('"version":1'))
  assert.ok(first.markdown.includes('"kind":"donut"'))
  assert.ok(first.markdown.includes('{"broken": true}'), '无法恢复的坏块应保持原文不动')
  assert.ok(first.markdown.includes('```dsh-svg id="keep-svg"'), 'dsh-svg 围栏应完整保留')

  // 幂等：再次执行不再变化
  const second = migrateLegacyMarkdown(first.markdown, isValidNormalizedPlot)
  assert.equal(second.changed, false)
  assert.equal(second.markdown, first.markdown)
})

test('migrateLegacyLayout 升级 v1 与历史 columns 模式并完整保留手动坐标', () => {
  const map = emptyMap()
  map.nodes = [
    { id: 'a', title: '甲', summary: '', category: 'blue', icon: 'book' },
    { id: 'b', title: '乙', summary: '', category: 'sage', icon: 'idea' },
  ]
  map.views[0].groups = [
    { id: 'g1', title: '组一', number: '1', category: 'blue' },
    { id: 'g2', title: '组二', number: '2', category: 'sage' },
  ]
  map.views[0].occurrences = [
    { nodeId: 'a', groupId: 'g1' },
    { nodeId: 'b', groupId: 'g2' },
  ]
  const v1 = fillLayout(map, undefined, {})
  v1.schemaVersion = 1
  v1.views[0].nodes[0] = { ...v1.views[0].nodes[0], x: 123, y: 456, manual: true }

  const upgradedV1 = migrateLegacyLayout(v1, map)
  assert.equal(upgradedV1.changed, true)
  assert.equal(upgradedV1.layout?.schemaVersion, 2)
  assert.equal(upgradedV1.layout?.views[0].mode, 'vertical')
  assert.deepEqual(upgradedV1.layout?.views[0].nodes[0], v1.views[0].nodes[0])

  const legacyColumns = {
    schemaVersion: 2 as const,
    mapId: map.id,
    views: [{ ...upgradedV1.layout!.views[0], mode: 'columns' as const }],
  }
  const upgradedCols = migrateLegacyLayout(legacyColumns, map)
  assert.equal(upgradedCols.changed, true)
  assert.deepEqual(upgradedCols.layout?.views[0], { ...legacyColumns.views[0], mode: 'vertical' })

  // 幂等
  assert.equal(migrateLegacyLayout(upgradedCols.layout, map).changed, false)
})

test('完整历史 grid 布局保留双列坐标、组框和固定状态，读取不触发迁移或重排', () => {
  const map = sampleMap()
  const root = map.views[0]
  root.groups = [
    { id: 'left', title: '左', number: '1', category: 'blue' },
    { id: 'right', title: '右', number: '2', category: 'sage' },
  ]
  root.occurrences = [{ nodeId: 'a', groupId: 'left' }, { nodeId: 'b', groupId: 'right' }]
  const layout = fillLayout(map, { schemaVersion: 2, mapId: map.id, views: [] }, {})
  const view = layout.views[0]
  view.mode = 'grid'
  view.nodes[0].manual = true
  view.nodes[1].x = view.nodes[0].x + 500
  view.nodes[1].y = view.nodes[0].y
  view.groups[1].x = view.groups[0].x + 500
  view.groups[1].y = view.groups[0].y
  const original = structuredClone(layout)
  assert.deepEqual(migrateLegacyLayout(layout, map), { layout: original, changed: false, changes: [] })
  assert.equal(planLegacyMapMigration({ map, layout, notes: {} }, isValidNormalizedPlot).needsMigration, false)
  assert.deepEqual(fillLayout(map, layout, { 'root/b': 420 }), original)
})

test('migrateLegacyLibrary 自动展平旧嵌套文件夹并清理孤儿归属与重复排序', () => {
  const legacy = {
    schemaVersion: 1,
    folders: [
      { id: 'root-f', title: '总目录', parentId: null },
      { id: 'child-f', title: '子目录', parentId: 'root-f' },
      { id: 'other-f', title: '其他', parentId: null },
    ],
    mapFolders: { m1: 'child-f', m2: 'missing-folder' },
    rootMapOrder: ['m3', 'm3'],
    folderMapOrders: { 'child-f': ['m1', 'm3'], ghost: ['m9'] },
  }
  const result = migrateLegacyLibrary(legacy)
  assert.ok(result)
  assert.equal(result.changed, true)
  assert.deepEqual(result.data.folders.map(f => [f.id, f.parentId]), [
    ['root-f', null],
    ['child-f', null],
    ['other-f', null],
  ])
  assert.deepEqual(result.data.mapFolders, { m1: 'child-f' })
  assert.deepEqual(result.data.rootMapOrder, ['m3'])
  assert.deepEqual(result.data.folderMapOrders, { 'child-f': ['m1'] })

  // 幂等
  const again = migrateLegacyLibrary(result.data)
  assert.ok(again)
  assert.equal(again.changed, false)
})

test('planLegacyMapMigration 整体识别旧地图并生成幂等迁移计划', () => {
  const map = sampleMap()
  const layout = fillLayout(map, undefined, {})
  layout.schemaVersion = 1
  const snapshot = {
    map,
    layout,
    notes: {
      a: '```dsh-plot\n{"type":"fn","expr":"x^2"}\n```',
      b: '普通笔记无需改动',
    },
  }
  const plan = planLegacyMapMigration(snapshot, isValidNormalizedPlot)
  assert.equal(plan.needsMigration, true)
  assert.equal(plan.layout?.schemaVersion, 2)
  assert.ok(plan.notes.a?.includes('"kind":"function"'))
  assert.equal(plan.notes.b, undefined)

  const afterPlan = planLegacyMapMigration(
    { map, layout: plan.layout, notes: { ...snapshot.notes, ...plan.notes } },
    isValidNormalizedPlot,
  )
  assert.equal(afterPlan.needsMigration, false)
})
