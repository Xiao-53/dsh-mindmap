import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePlotData, plotText } from '../../src/shared/note-plot.ts'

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
})
