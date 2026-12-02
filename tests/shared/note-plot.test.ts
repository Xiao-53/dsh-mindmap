import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { compileVisualBlock, parsePlotData, plotText } from '../../src/shared/note-visual.ts'
import { changeNoteVisual, manualVisualDelta, noteBlocks, noteVisuals } from '../../src/shared/note-markdown.ts'
import { captureNoteGap, insertAnchoredNote } from '../../src/shared/note-position.ts'
import { sanitizeSvg, SVG_MAX_ELEMENTS } from '../../src/shared/svg-sanitizer.ts'
import { matchVisualFenceAt, parseVisualFenceHeader, scanVisualFences } from '../../src/shared/visual-fence.ts'

test('parsePlotData 支持全部 7 种原生 SVG 图型并保持 version 1 严格校验', () => {
  const fn = parsePlotData(JSON.stringify({
    version: 1, id: 'fn-1', kind: 'function', title: '正弦波',
    series: [{ expression: 'sin(x)', label: '正弦' }],
  }))
  assert.equal(fn.error, undefined)
  assert.equal(fn.data?.kind, 'function')
  assert.equal(fn.expressions?.length, 1)
  assert.ok(plotText(fn.data!).includes('y = sin(x)'))

  const area = parsePlotData(JSON.stringify({
    version: 1, id: 'area-1', kind: 'area',
    series: [{ label: '吞吐', unit: 'req/s', values: [10, 25, null, 40] }],
  }))
  assert.equal(area.error, undefined)
  assert.equal(area.data?.kind, 'area')
  assert.deepEqual(area.data?.kind === 'area' ? area.data.categories : [], ['1', '2', '3', '4'])
  assert.ok(plotText(area.data!).includes('3=缺值'))

  const scatter = parsePlotData(JSON.stringify({
    version: 1, id: 'sc-1', kind: 'scatter', xLabel: '步数', yLabel: '损失',
    series: [{ label: '训练集', points: [[1, 0.9], [2, 0.5], [3, 0.2]] }],
  }))
  assert.equal(scatter.error, undefined)
  assert.equal(scatter.data?.kind, 'scatter')
  assert.ok(plotText(scatter.data!).includes('(2, 0.5)'))

  const donut = parsePlotData(JSON.stringify({
    version: 1, id: 'dn-1', kind: 'donut', title: '耗时占比', unit: 'ms',
    items: [{ label: '计算', value: 60 }, { label: '通信', value: 40 }],
  }))
  assert.equal(donut.error, undefined)
  assert.equal(donut.data?.kind, 'donut')
  assert.ok(plotText(donut.data!).includes('60.0%'))

  const pie = parsePlotData(JSON.stringify({
    version: 1, id: 'pie-1', kind: 'pie',
    items: [{ label: '单项', value: 100 }],
  }))
  assert.equal(pie.error, undefined)
  assert.equal(pie.data?.kind, 'pie')

  // 异常输入拒绝
  assert.ok(parsePlotData(JSON.stringify({
    version: 1, id: 'bad-pie', kind: 'pie',
    items: [{ label: '零', value: 0 }],
  })).error)
  assert.ok(parsePlotData(JSON.stringify({
    version: 1, id: 'bad-neg', kind: 'donut',
    items: [{ label: '负', value: -1 }],
  })).error)
  assert.ok(parsePlotData(JSON.stringify({
    version: 1, id: 'bad-bar', kind: 'bar',
    series: [{ label: '无类目', values: [1, 2] }],
  })).error)
  assert.ok(parsePlotData(JSON.stringify({
    version: 1, id: 'bad-scatter', kind: 'scatter',
    series: [{ label: '空点集', points: [] }],
  })).error)
  assert.ok(parsePlotData(JSON.stringify({
    version: 1, id: 'wrong-place', kind: 'svg',
  })).error?.includes('dsh-svg'))
})

test('visual-fence 统一扫描支持多行空行、头行参数、EOF 未闭合围栏与精确缩进行号', () => {
  assert.deepEqual(parseVisualFenceHeader(`id="arch-flow" title="请求流水线"`), { id: 'arch-flow', title: '请求流水线' })
  assert.deepEqual(parseVisualFenceHeader(`title='内存 布局' id='mem-1'`), { id: 'mem-1', title: '内存 布局' })
  assert.ok(parseVisualFenceHeader(`id="unclosed`).error)

  // 多行带空行的 dsh-plot 与 dsh-svg 均能完整扫描
  const doc = [
    '## 说明',
    '',
    '```dsh-plot',
    '{',
    '  "version": 1,',
    '',
    '  "id": "multi-plot",',
    '  "kind": "function",',
    '  "series": [{"expression": "x^2"}]',
    '}',
    '```',
    '',
    '```dsh-svg id="multi-svg" title="含空行矢量图"',
    '<svg viewBox="0 0 200 100">',
    '  <rect x="10" y="10" width="80" height="40" fill="var(--atlas-accent-soft)"/>',
    '',
    '  <text x="50" y="34" text-anchor="middle" fill="var(--atlas-ink)">模块 A</text>',
    '</svg>',
    '```',
  ].join('\n')

  const scanned = scanVisualFences(doc)
  assert.equal(scanned.length, 2)
  assert.equal(scanned[0].kind, 'plot')
  assert.equal(scanned[0].closed, true)
  assert.equal(scanned[0].indented, false)
  assert.equal(scanned[1].kind, 'svg')
  assert.equal(scanned[1].id, 'multi-svg')
  assert.equal(scanned[1].title, '含空行矢量图')
  assert.equal(scanned[1].closed, true)

  const visuals = noteVisuals(doc)
  assert.equal(visuals.length, 2)
  assert.equal(visuals[0].error, undefined)
  assert.equal(visuals[0].artifact?.kind, 'function')
  assert.ok(visuals[0].artifact?.svg.includes('var(--atlas-series-1)'))
  assert.equal(visuals[1].error, undefined)
  assert.equal(visuals[1].artifact?.kind, 'svg')
  assert.equal(visuals[1].artifact?.title, '含空行矢量图')

  // EOF 未闭合围栏返回明确诊断
  const unclosed = '```dsh-svg id="eof-1" title="未闭合"\n<svg viewBox="0 0 10 10">\n\n<rect x="0" y="0" width="5" height="5"/>'
  const unclosedFence = matchVisualFenceAt(unclosed, 0)
  assert.ok(unclosedFence)
  assert.equal(unclosedFence.closed, false)
  const compiled = compileVisualBlock(unclosedFence)
  assert.equal(compiled.error, '图块缺少结束围栏')
  assert.equal(compiled.artifact, undefined)
})

test('svg-sanitizer 白名单净化拒绝所有危险标签/属性/协议/实体走私/循环引用并自动命名空间隔离 ID', () => {
  // 合法声明式 SVG（含 defs/marker/linearGradient/use/var(--atlas-*) 与缺省 header 回退）
  const good = `<svg viewBox="0 0 240 120">
    <title>组件回退标题</title>
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="var(--atlas-accent)"/>
        <stop offset="100%" stop-color="var(--atlas-ok)"/>
      </linearGradient>
      <g id="badge"><circle cx="10" cy="10" r="6" fill="var(--atlas-warn)"/></g>
    </defs>
    <rect x="8" y="8" width="120" height="40" rx="6" fill="url(#bg)"/>
    <use href="#badge" x="150" y="20"/>
    <text x="68" y="32" text-anchor="middle" fill="var(--atlas-ink)">核心节点</text>
  </svg>`
  const okRes = sanitizeSvg(good, { blockId: 'good-1' })
  assert.equal(okRes.ok, true)
  if (okRes.ok) {
    assert.equal(okRes.titleFromSvg, '组件回退标题')
    assert.ok(okRes.plainText.includes('核心节点'))
    assert.match(okRes.svg, /id="dshv-[a-f0-9]{8}-bg"/)
    assert.match(okRes.svg, /fill="url\(#dshv-[a-f0-9]{8}-bg\)"/)
    assert.match(okRes.svg, /href="#dshv-[a-f0-9]{8}-badge"/)
  }

  // 各类攻击与非法输入必须全部拒绝
  const maliciousCases: Array<[string, string]> = [
    ['script 标签', '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>'],
    ['foreignObject', '<svg viewBox="0 0 10 10"><foreignObject><div>x</div></foreignObject></svg>'],
    ['iframe', '<svg viewBox="0 0 10 10"><iframe src="https://evil.test"/></svg>'],
    ['image', '<svg viewBox="0 0 10 10"><image href="https://evil.test/a.png"/></svg>'],
    ['style 标签', '<svg viewBox="0 0 10 10"><style>@import url(https://evil.test);</style></svg>'],
    ['animate 动画', '<svg viewBox="0 0 10 10"><rect x="0" y="0" width="5" height="5"><animate attributeName="x" to="5"/></rect></svg>'],
    ['set 动画', '<svg viewBox="0 0 10 10"><set attributeName="onmouseover" to="alert(1)"/></svg>'],
    ['on* 事件', '<svg viewBox="0 0 10 10"><rect x="0" y="0" width="5" height="5" onclick="alert(1)"/></svg>'],
    ['javascript href', '<svg viewBox="0 0 10 10"><use href="javascript:alert(1)"/></svg>'],
    ['实体走私 javascript', '<svg viewBox="0 0 10 10"><use href="&#106;avascript:alert(1)"/></svg>'],
    ['外部 https url()', '<svg viewBox="0 0 10 10"><rect x="0" y="0" width="5" height="5" fill="url(https://evil.test/a#g)"/></svg>'],
    ['内联危险 style', '<svg viewBox="0 0 10 10"><rect x="0" y="0" width="5" height="5" style="background:url(https://evil.test)"/></svg>'],
    ['DOCTYPE XXE', '<!DOCTYPE svg [<!ENTITY xxe "bad">]><svg viewBox="0 0 10 10"></svg>'],
    ['未声明局部引用', '<svg viewBox="0 0 10 10"><rect x="0" y="0" width="5" height="5" fill="url(#missing)"/></svg>'],
    ['循环 use 引用', '<svg viewBox="0 0 10 10"><defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/></svg>'],
    ['缺少 viewBox', '<svg width="100" height="100"><rect x="0" y="0" width="5" height="5"/></svg>'],
    ['负宽高 viewBox', '<svg viewBox="0 0 -10 10"><rect x="0" y="0" width="5" height="5"/></svg>'],
    ['超过元素上限', `<svg viewBox="0 0 100 100">${'<rect x="0" y="0" width="1" height="1"/>'.repeat(SVG_MAX_ELEMENTS + 1)}</svg>`],
    ['超过 128 KiB 上限', `<svg viewBox="0 0 100 100"><desc>${'a'.repeat(130 * 1024)}</desc></svg>`],
  ]

  for (const [label, payload] of maliciousCases) {
    const res = sanitizeSvg(payload, { blockId: 'mal-1' })
    assert.equal(res.ok, false, `应当拒绝：${label}`)
  }
})

test('dsh-svg 与 dsh-plot 共享唯一 ID 查重、拖拽重排、删除/撤销增量与 insertAnchoredNote', async () => {
  const plotFence = '```dsh-plot\n{"version":1,"id":"shared-1","kind":"function","series":[{"expression":"x"}]}\n```'
  const svgFence = [
    '```dsh-svg id="svg-1" title="示意图"',
    '<svg viewBox="0 0 120 60">',
    '',
    '  <rect x="4" y="4" width="112" height="52" rx="6" fill="var(--atlas-surface-alt)" stroke="var(--atlas-border)"/>',
    '</svg>',
    '```',
  ].join('\n')

  // 1) 跨 dsh-plot 与 dsh-svg 重复 ID 冲突检测
  const dupDoc = `${plotFence}\n\n${svgFence.replace('id="svg-1"', 'id="shared-1"')}`
  const dupTokens = noteVisuals(dupDoc)
  assert.equal(dupTokens.length, 2)
  assert.ok(dupTokens.every(t => t.error === '图块 ID 重复' && !t.artifact))

  // 2) 拖拽重排与删除/撤销增量
  const doc = `前文段落\n\n${svgFence}\n\n后文段落`
  const { blocks } = noteBlocks(doc)
  const moved = changeNoteVisual(doc, 'svg-1', blocks.at(-1)!.end)
  assert.ok(moved)
  assert.ok(moved.indexOf('后文段落') < moved.indexOf('```dsh-svg'))

  const removed = changeNoteVisual(doc, 'svg-1')
  assert.ok(removed)
  assert.equal(noteVisuals(removed).length, 0)
  const delta = manualVisualDelta(doc, removed)
  assert.ok(delta)
  assert.equal(delta.removed.length, 1)
  assert.equal(delta.removed[0][0], 'svg-1')

  // 3) insertAnchoredNote 通过 kind='plot' 无障碍插入多行带空行的 dsh-svg
  const baseNote = '第一段文字。\n\n第二段文字。'
  const gap = await captureNoteGap(baseNote, 'map-1', 'node-1', 1)
  assert.ok(gap)
  const inserted = await insertAnchoredNote(baseNote, gap.anchor, 'plot', svgFence)
  const insertedVisuals = noteVisuals(inserted)
  assert.equal(insertedVisuals.length, 1)
  assert.equal(insertedVisuals[0].artifact?.id, 'svg-1')
  assert.equal(insertedVisuals[0].artifact?.kind, 'svg')
})

test('参考手册 plots.md 内所有 dsh-plot 与 dsh-svg 范例均可无错编译', async () => {
  const guide = await readFile(new URL('../../src/server/prompts/mindmap/references/plots.md', import.meta.url), 'utf8')
  const visuals = noteVisuals(guide)
  assert.ok(visuals.some(v => v.visualKind === 'plot'), 'plots.md 应含 dsh-plot 范例')
  assert.ok(visuals.some(v => v.visualKind === 'svg'), 'plots.md 应含 dsh-svg 范例')
  for (const visual of visuals) {
    assert.equal(visual.error, undefined, `plots.md 范例编译失败 (${visual.id}): ${visual.error}`)
    assert.ok(visual.artifact)
  }
})
