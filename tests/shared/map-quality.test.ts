import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { KnowledgeMap } from '../../src/shared/map-types.ts'
import {
  collectWarningsWithContext,
  computeTier1Metrics,
  computeTier3BatchReport,
  finalizeWarnings,
  findIndentedDshPlots,
  findInvalidKatexInInline,
  findInvalidKatexInNote,
  visualCharWidth,
  type AtlasWarning,
  type WarningInspectionContext,
} from '../../src/shared/map-quality.ts'

function fullCreateContext(map: KnowledgeMap, hasNotesDir = true): WarningInspectionContext {
  return {
    mode: 'create',
    hasNotesDir,
    hasRemoveNotes: false,
    previousNotesEmpty: true,
    notesUpdateCount: hasNotesDir ? map.nodes.length : 0,
    touchedNodeIds: new Set(map.nodes.map(n => n.id)),
    touchedNoteNodeIds: new Set(map.nodes.map(n => n.id)),
    touchedViewIds: new Set(map.views.map(v => v.id)),
    touchedGroupKeys: new Set(map.views.flatMap(v => v.groups.map(g => `${v.id}/${g.id}`))),
    touchedRelationIds: new Set(map.relations.map(r => r.id)),
  }
}

test('findIndentedDshPlots 精确检出列表/引用块缩进图块并跳过外层代码块示例', () => {
  // 正例 1：列表项内缩进 dsh-plot（精确返回第 4 行）
  const listIndented = [
    '## 实现步骤',
    '',
    '- 步骤一：',
    '  ```dsh-plot',
    '  {"version":1,"id":"p1","kind":"function","series":[{"expression":"x^2"}]}',
    '  ```',
  ].join('\n')
  const listHits = findIndentedDshPlots(listIndented)
  assert.equal(listHits.length, 1)
  assert.equal(listHits[0].line, 4)
  assert.equal(listHits[0].kind, 'plot')

  // 正例 1b：列表项内缩进 dsh-svg（精确返回第 3 行）
  const listSvg = [
    '- 架构说明：',
    '',
    '  ```dsh-svg id="s1" title="图"',
    '  <svg viewBox="0 0 100 50"><rect x="0" y="0" width="100" height="50"/></svg>',
    '  ```',
  ].join('\n')
  const svgHits = findIndentedDshPlots(listSvg)
  assert.equal(svgHits.length, 1)
  assert.equal(svgHits[0].line, 3)
  assert.equal(svgHits[0].kind, 'svg')

  // 正例 2：引用块内 dsh-plot
  const quoted = [
    '> ```dsh-plot',
    '> {"version":1,"id":"p2","kind":"function","series":[{"expression":"x"}]}',
    '> ```',
  ].join('\n')
  assert.equal(findIndentedDshPlots(quoted).length, 1)

  // 正例 3：既有顶层合法图块又有列表缩进图块
  const mixed = [
    '```dsh-plot',
    '{"version":1,"id":"ok","kind":"function","series":[{"expression":"x"}]}',
    '```',
    '',
    '- 说明：',
    '  ```dsh-plot',
    '  {"version":1,"id":"bad","kind":"function","series":[{"expression":"x^2"}]}',
    '  ```',
  ].join('\n')
  assert.equal(findIndentedDshPlots(mixed).length, 1)

  // 反例 1：标准顶层 dsh-plot
  const validTop = [
    '## 函数曲线',
    '',
    '```dsh-plot',
    '{"version":1,"id":"ok","kind":"function","series":[{"expression":"x^2"}]}',
    '```',
  ].join('\n')
  assert.equal(findIndentedDshPlots(validTop).length, 0)

  // 反例 2：外层四反引号/波浪线代码块中的示例文本不误报
  const outerBackticks = [
    '````markdown',
    '```dsh-plot',
    '{"version":1,"id":"demo","kind":"function","series":[{"expression":"x"}]}',
    '```',
    '````',
  ].join('\n')
  assert.equal(findIndentedDshPlots(outerBackticks).length, 0)

  const outerTildes = [
    '~~~markdown',
    '- 演示：',
    '  ```dsh-plot',
    '  {"version":1,"id":"demo","kind":"function","series":[{"expression":"x"}]}',
    '  ```',
    '~~~',
  ].join('\n')
  assert.equal(findIndentedDshPlots(outerTildes).length, 0)
})

test('findInvalidKatexInInline 与 findInvalidKatexInNote 准确检出坏公式且不误报合法公式与代码块', () => {
  assert.equal(findInvalidKatexInInline('损失 $\\frac{1}{$ 校验').length, 1)
  assert.equal(findInvalidKatexInInline('范数 \\(\\sqrt{\\) 异常').length, 1)
  assert.equal(findInvalidKatexInInline('损失 $L(\\theta)$ 与 $\\lVert w \\rVert_2^2$').length, 0)

  const noteWithBadAndGood = [
    '合法行内 $\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)$。',
    '',
    '坏掉的行内 $\\frac{1}{\\left( x}$ 片段。',
    '',
    '```latex',
    '$\\frac{1}{$ 代码块内不检测',
    '```',
    '',
    '$$',
    '\\sum_{i=1}^{',
    '$$',
  ].join('\n')
  const hits = findInvalidKatexInNote(noteWithBadAndGood)
  assert.equal(hits.length, 2)
  assert.equal(hits[0].display, false)
  assert.equal(hits[0].line, 3)
  assert.equal(hits[1].display, true)
  assert.equal(hits[1].line, 9)
})

test('P0 软告警补齐精确文件路径与行号（缩进 dsh-plot/dsh-svg 与多行笔记/标题/边标签坏 KaTeX）', () => {
  const map: KnowledgeMap = {
    schemaVersion: 1,
    id: 'map-p0-loc',
    title: 'P0 定位测试',
    rootViewId: 'root',
    nodes: [
      {
        id: 'n1',
        title: '正常标题',
        summary: '第一行正常\n第二行坏公式 $\\frac{1}{$',
        category: 'blue',
        icon: 'formula',
        notePath: 'notes/n1.md',
      },
      {
        id: 'n2',
        title: '普通节点',
        summary: '正常摘要',
        category: 'sage',
        icon: 'book',
        notePath: 'notes/n2.md',
      },
    ],
    views: [
      {
        id: 'root',
        title: '根视图',
        parentViewId: null,
        groups: [],
        occurrences: [{ nodeId: 'n1' }, { nodeId: 'n2' }],
        relationIds: ['r1'],
      },
    ],
    relations: [
      { id: 'r1', fromNodeId: 'n1', toNodeId: 'n2', type: 'dependency', label: '$\\sqrt{$' },
    ],
  }
  const notes: Record<string, string> = {
    n1: [
      '## 推导说明',
      '',
      '正常文本。',
      '',
      '坏行内 $\\frac{1}{\\left( x}$ 公式。',
      '',
      '- 缩进示意图：',
      '  ```dsh-svg id="s1" title="示意"',
      '  <svg viewBox="0 0 100 50"><rect x="0" y="0" width="100" height="50"/></svg>',
      '  ```',
    ].join('\n'),
    n2: [
      '## 多行公式',
      '',
      '$$',
      '\\sum_{i=1}^{',
      '$$',
    ].join('\n'),
  }

  const report = collectWarningsWithContext(map, notes, fullCreateContext(map, true))
  const svgWarn = report.warnings.find(w => w.code === 'indented_dsh_plot' && w.scope === 'node:n1')
  assert.ok(svgWarn)
  assert.equal(svgWarn.severity, 'P0')
  assert.equal(svgWarn.location, 'notes/n1.md:8')
  assert.match(svgWarn.message, /notes\/n1\.md:8/)
  assert.match(svgWarn.message, /dsh-svg/)

  const n1Katex = report.warnings.find(w => w.code === 'invalid_katex_syntax' && w.scope === 'node:n1')
  assert.ok(n1Katex)
  assert.equal(n1Katex.location, 'node:n1.summary:2')
  assert.match(n1Katex.message, /node:n1\.summary:2/)
  assert.match(n1Katex.message, /notes\/n1\.md:5/)

  const n2Katex = report.warnings.find(w => w.code === 'invalid_katex_syntax' && w.scope === 'node:n2')
  assert.ok(n2Katex)
  assert.equal(n2Katex.location, 'notes/n2.md:3')
  assert.match(n2Katex.message, /notes\/n2\.md:3/)

  const relKatex = report.warnings.find(w => w.code === 'invalid_katex_syntax' && w.scope === 'relation:r1')
  assert.ok(relKatex)
  assert.equal(relKatex.location, 'relation:r1.label')
  assert.match(relKatex.message, /relation:r1\.label/)
})

test('visualCharWidth 按视觉等效宽度估算并保护规范 LaTeX 公式卡片', () => {
  assert.equal(visualCharWidth('损失函数'), 4)
  assert.equal(visualCharWidth('API Gate'), 4)
  assert.equal(visualCharWidth('**[超链接](https://example.com)** `code`'), 5.5)

  // 源码 46 字符的规范 LaTeX，视觉等效宽度应远小于 16
  const formula = '$\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)$'
  assert.ok(formula.length > 40)
  assert.ok(visualCharWidth(formula) < 16, `视觉宽度=${visualCharWidth(formula)}`)

  const complexCardSummary =
    '沿负梯度迭代 $\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)$，回归常用 $\\frac{1}{n}\\sum_{i=1}^n (y_i - \\hat{y}_i)^2$ 度量偏差。'
  assert.ok(complexCardSummary.length > 100)
  assert.ok(visualCharWidth(complexCardSummary) < 60, `视觉宽度=${visualCharWidth(complexCardSummary)}`)
})

test('4 项 P1 结构与拓扑传感器严格遵循全部阈值边界', () => {
  const mkNodes = (count: number, prefix = 'n') =>
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}${i}`,
      title: `节点${i}`,
      summary: '核心职责是校验输入参数并输出结构化状态记录，确保边界条件可验证。',
      category: 'blue' as const,
      icon: 'book' as const,
    }))

  // 1) view_node_overflow: 20 合规，21 触发，26 追加 Sifting 降级说明
  const map20: KnowledgeMap = {
    schemaVersion: 1,
    id: 'm20',
    title: '20节点图',
    rootViewId: 'root',
    nodes: mkNodes(20),
    views: [
      {
        id: 'root',
        title: '根视图',
        parentViewId: null,
        groups: [
          { id: 'g1', title: '一阶段', number: '1', category: 'blue' },
          { id: 'g2', title: '二阶段', number: '2', category: 'sage' },
          { id: 'g3', title: '三阶段', number: '3', category: 'plum' },
          { id: 'g4', title: '四阶段', number: '4', category: 'gold' },
        ],
        occurrences: Array.from({ length: 20 }, (_, i) => ({
          nodeId: `n${i}`,
          groupId: `g${Math.floor(i / 5) + 1}`,
        })),
        relationIds: ['r1'],
      },
    ],
    relations: [{ id: 'r1', fromNodeId: 'n0', toNodeId: 'n1', type: 'dependency' }],
  }
  assert.equal(collectWarningsWithContext(map20, {}, fullCreateContext(map20, false)).warnings.length, 0)

  const map26: KnowledgeMap = {
    ...map20,
    nodes: mkNodes(26),
    views: [
      {
        ...map20.views[0],
        groups: [
          ...map20.views[0].groups,
          { id: 'g5', title: '五阶段', number: '5', category: 'terra' },
        ],
        occurrences: Array.from({ length: 26 }, (_, i) => ({
          nodeId: `n${i}`,
          groupId: `g${Math.min(5, Math.floor(i / 5) + 1)}`,
        })),
      },
    ],
  }
  const w26 = collectWarningsWithContext(map26, {}, fullCreateContext(map26, false)).warnings
  const overflow26 = w26.find(w => w.code === 'view_node_overflow')
  assert.ok(overflow26)
  assert.equal(overflow26.severity, 'P1')
  assert.match(overflow26.message, /Sifting/)

  // 2) shallow_subgraph + group_density_extreme + zero_edge_or_spaghetti
  const complexMap: KnowledgeMap = {
    schemaVersion: 1,
    id: 'm-topo',
    title: '拓扑缺陷',
    rootViewId: 'root',
    nodes: [
      { ...mkNodes(1, 'p')[0], childViewId: 'sub' },
      ...mkNodes(12, 'k'),
      ...mkNodes(2, 's'),
    ],
    views: [
      {
        id: 'root',
        title: '总览',
        parentViewId: null,
        groups: [
          { id: 'big', title: '堆积组', number: '1', category: 'blue' },
          { id: 's1', title: '单卡1', number: '2', category: 'sage' },
          { id: 's2', title: '单卡2', number: '3', category: 'plum' },
          { id: 's3', title: '单卡3', number: '4', category: 'gold' },
        ],
        occurrences: [
          { nodeId: 'p0', groupId: 'big' },
          ...Array.from({ length: 7 }, (_, i) => ({ nodeId: `k${i}`, groupId: 'big' })), // big=8
          { nodeId: 'k7', groupId: 's1' },
          { nodeId: 'k8', groupId: 's2' },
          { nodeId: 'k9', groupId: 's3' },
          { nodeId: 'k10' },
          { nodeId: 'k11' },
        ],
        relationIds: Array.from({ length: 6 }, (_, i) => `deg-${i}`), // p0 度数 = 6
      },
      {
        id: 'sub',
        title: '浅子图',
        parentViewId: 'root',
        centerNodeId: 'p0',
        groups: [],
        occurrences: [{ nodeId: 's0' }, { nodeId: 's1' }], // 2 节点浅子图
        relationIds: [],
      },
      {
        id: 'wall',
        title: '无边卡片墙',
        parentViewId: 'root',
        groups: [],
        occurrences: Array.from({ length: 6 }, (_, i) => ({ nodeId: `k${i}` })), // 6 未分组且 0 边
        relationIds: [],
      },
    ],
    relations: Array.from({ length: 6 }, (_, i) => ({
      id: `deg-${i}`,
      fromNodeId: 'p0',
      toNodeId: `k${i}`,
      type: 'dependency' as const,
    })),
  }
  const wTopo = collectWarningsWithContext(complexMap, {}, fullCreateContext(complexMap, false)).warnings
  assert.ok(wTopo.some(w => w.code === 'shallow_subgraph' && w.scope === 'view:sub'))
  assert.ok(wTopo.some(w => w.code === 'group_density_extreme' && w.scope === 'group:root/big'))
  assert.ok(wTopo.some(w => w.code === 'group_density_extreme' && w.scope === 'view:root'))
  assert.ok(wTopo.some(w => w.code === 'group_density_extreme' && w.scope === 'view:wall'))
  assert.ok(wTopo.some(w => w.code === 'zero_edge_or_spaghetti' && w.scope === 'view:wall'))
  assert.ok(wTopo.some(w => w.code === 'zero_edge_or_spaghetti' && w.scope === 'node:root/p0'))
})

test('3 项 P2 传感器验证：短边标签、窄卡文案与同组极差、带子图父节点缺正文及公式卡片零误报', () => {
  const map: KnowledgeMap = {
    schemaVersion: 1,
    id: 'm-p2',
    title: 'P2 检测',
    rootViewId: 'root',
    nodes: [
      {
        id: 'parent',
        title: '调度核心',
        summary: '负责解析任务依赖并协调子节点并发执行，异常时触发事务回滚保障状态一致。',
        category: 'blue',
        icon: 'layers',
        childViewId: 'sub',
      },
      {
        id: 'formula-ok',
        title: '$\\lVert w \\rVert_2^2$ 正则项',
        summary:
          '沿负梯度迭代 $\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)$，结合 $\\frac{1}{n}\\sum_{i=1}^n (y_i - \\hat{y}_i)^2$ 控制偏差。',
        category: 'blue',
        icon: 'formula',
      },
      {
        id: 'too-long',
        title: '这是一个视觉宽度明显超过十六个汉字上限的超长节点标题示例',
        summary:
          '这是一个故意写得非常冗长且未下沉到详情正文的节点摘要描述，目的是验证视觉等效宽度超过七十五个汉字时会准确触发卡片文案失衡软告警，同时与同组最简短摘要拉开超过五十个汉字的极差。',
        category: 'sage',
        icon: 'book',
      },
      {
        id: 'too-short',
        title: '简短卡',
        summary: '很短的摘要',
        category: 'sage',
        icon: 'book',
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `c${i}`,
        title: `子项${i}`,
        summary: '子图成员负责执行独立步骤并向父级报告可检验的状态结果。',
        category: 'plum' as const,
        icon: 'check' as const,
      })),
    ],
    views: [
      {
        id: 'root',
        title: '根',
        parentViewId: null,
        groups: [
          { id: 'g1', title: '公式组', number: '1', category: 'blue' },
          { id: 'g2', title: '失衡组', number: '2', category: 'sage' },
        ],
        occurrences: [
          { nodeId: 'parent', groupId: 'g1' },
          { nodeId: 'formula-ok', groupId: 'g1' },
          { nodeId: 'too-long', groupId: 'g2' },
          { nodeId: 'too-short', groupId: 'g2' },
        ],
        relationIds: ['rel-short', 'rel-long'],
      },
      {
        id: 'sub',
        title: '子图',
        parentViewId: 'root',
        centerNodeId: 'parent',
        groups: [],
        occurrences: Array.from({ length: 4 }, (_, i) => ({ nodeId: `c${i}` })),
        relationIds: [],
      },
    ],
    relations: [
      { id: 'rel-short', fromNodeId: 'parent', toNodeId: 'formula-ok', type: 'dependency', label: '提供梯度' },
      {
        id: 'rel-long',
        fromNodeId: 'too-long',
        toNodeId: 'too-short',
        type: 'supplement',
        label: '异步回调通知最终失败原因',
      },
    ],
  }

  // 两步建图第一步（hasNotesDir = false）：豁免 subgraph_parent_missing_note
  const step1 = collectWarningsWithContext(map, {}, fullCreateContext(map, false)).warnings
  assert.equal(step1.some(w => w.code === 'subgraph_parent_missing_note'), false)
  assert.equal(step1.some(w => w.scope === 'node:formula-ok'), false, '公式卡片不应被误报')
  assert.equal(step1.some(w => w.scope === 'relation:rel-short'), false)
  assert.ok(step1.some(w => w.code === 'edge_label_likely_truncated' && w.scope === 'relation:rel-long'))
  assert.ok(step1.some(w => w.code === 'card_text_imbalance' && w.scope === 'node:too-long'))
  assert.ok(step1.some(w => w.code === 'card_text_imbalance' && w.scope === 'group:root/g2'))

  // 携带正文（hasNotesDir = true）：检出 subgraph_parent_missing_note
  const step2 = collectWarningsWithContext(map, {}, fullCreateContext(map, true)).warnings
  assert.ok(step2.some(w => w.code === 'subgraph_parent_missing_note' && w.scope === 'node:parent'))
})

test('finalizeWarnings 支持去重、P0→P1→P2 稳定排序及 12 条上限截断（P0 永不截断）', () => {
  const mk = (code: AtlasWarning['code'], severity: AtlasWarning['severity'], scope: string): AtlasWarning => ({
    code,
    severity,
    scope,
    message: `${code}-${scope}`,
    fixHint: 'fix',
  })

  // 混排 + 重复 + 超 12 条（含 3 个 P0、6 个 P1、7 个 P2）
  const raw: AtlasWarning[] = [
    ...Array.from({ length: 7 }, (_, i) => mk('card_text_imbalance', 'P2', `node:p2-${i}`)),
    ...Array.from({ length: 6 }, (_, i) => mk('view_node_overflow', 'P1', `view:p1-${i}`)),
    mk('indented_dsh_plot', 'P0', 'node:p0-1'),
    mk('indented_dsh_plot', 'P0', 'node:p0-1'), // 重复 (code, scope)
    mk('invalid_katex_syntax', 'P0', 'node:p0-2'),
    mk('indented_dsh_plot', 'P0', 'node:p0-3'),
  ]
  const report = finalizeWarnings(raw)
  assert.equal(report.warnings.length, 12)
  assert.equal(report.warningsTruncated, 4) // 16 去重条 - 12 = 4
  assert.deepEqual(
    report.warnings.map(w => w.severity),
    ['P0', 'P0', 'P0', 'P1', 'P1', 'P1', 'P1', 'P1', 'P1', 'P2', 'P2', 'P2'],
  )

  // 当 P0 自身超过 12 条时全部保留，仅截断低优先级条目
  const manyP0: AtlasWarning[] = [
    mk('view_node_overflow', 'P1', 'view:v1'),
    ...Array.from({ length: 14 }, (_, i) => mk('invalid_katex_syntax', 'P0', `node:k-${i}`)),
  ]
  const p0Report = finalizeWarnings(manyP0)
  assert.equal(p0Report.warnings.length, 14)
  assert.equal(p0Report.warningsTruncated, 1)
  assert.ok(p0Report.warnings.every(w => w.severity === 'P0'))

  // 仅 14 条 P0、无低优先级被截断时省略 warningsTruncated
  const onlyP0Report = finalizeWarnings(manyP0.slice(1))
  assert.equal(onlyP0Report.warnings.length, 14)
  assert.equal('warningsTruncated' in onlyP0Report, false)
})

test('computeTier1Metrics、computeTier3BatchReport 与 eval-mindmap.mjs --json 离线体检正确区分跨题材与套壳批次', async () => {
  const theoryMap: KnowledgeMap = {
    schemaVersion: 1,
    id: 'map-theory',
    title: '梯度优化理论',
    rootViewId: 'root',
    nodes: [
      {
        id: 'loss',
        title: '损失函数 $L(\\theta)$',
        summary: '度量模型预测误差并作为反向传播优化的目标标量。',
        category: 'blue',
        icon: 'formula',
        notePath: 'notes/loss.md',
        childViewId: 'sub-loss',
      },
      {
        id: 'step',
        title: '梯度步进',
        summary: '沿负梯度方向按学习率更新模型权重以逼近极小值。',
        category: 'sage',
        icon: 'arrows',
      },
      {
        id: 'l2',
        title: '权重衰减',
        summary: '通过二范数惩罚抑制参数过大并改善模型泛化边界。',
        category: 'plum',
        icon: 'atom',
      },
      {
        id: 'lr',
        title: '学习率调度',
        summary: '按余弦退火动态调整步长以避免后期震荡发散。',
        category: 'plum',
        icon: 'target',
      },
      {
        id: 'clip',
        title: '梯度裁剪',
        summary: '限制梯度范数上限以防止深层网络数值溢出问题。',
        category: 'gold',
        icon: 'alert',
      },
      {
        id: 'mom',
        title: '动量项',
        summary: '引入历史梯度指数滑动平均以加速谷底方向收敛。',
        category: 'sage',
        icon: 'spark',
      },
    ],
    views: [
      {
        id: 'root',
        title: '优化总览',
        parentViewId: null,
        groups: [
          { id: 'g1', title: '1. 目标与步进', number: '1', category: 'blue' },
          { id: 'g2', title: '2. 稳定策略', number: '2', category: 'sage' },
        ],
        occurrences: [
          { nodeId: 'loss', groupId: 'g1' },
          { nodeId: 'step', groupId: 'g1' },
          { nodeId: 'mom', groupId: 'g2' },
          { nodeId: 'clip', groupId: 'g2' },
        ],
        relationIds: ['r1', 'r2'],
      },
      {
        id: 'sub-loss',
        title: '损失拆解',
        parentViewId: 'root',
        centerNodeId: 'loss',
        groups: [{ id: 'gs', title: '1. 约束与调度', number: '1', category: 'plum' }],
        occurrences: [
          { nodeId: 'l2', groupId: 'gs' },
          { nodeId: 'lr', groupId: 'gs' },
          { nodeId: 'step', groupId: 'gs' },
          { nodeId: 'clip', groupId: 'gs' },
        ],
        relationIds: ['r3'],
      },
    ],
    relations: [
      { id: 'r1', fromNodeId: 'loss', toNodeId: 'step', type: 'dependency', label: '提供梯度' },
      { id: 'r2', fromNodeId: 'mom', toNodeId: 'clip', type: 'dependency' },
      { id: 'r3', fromNodeId: 'l2', toNodeId: 'step', type: 'supplement', label: '衰减项' },
    ],
  }
  const theoryNotes: Record<string, string> = {
    loss: [
      '## 目标函数与解析曲线',
      '',
      '```dsh-plot',
      '{"version":1,"id":"quad","kind":"function","series":[{"expression":"x^2"}]}',
      '```',
    ].join('\n'),
  }

  const comparisonMap: KnowledgeMap = {
    schemaVersion: 1,
    id: 'map-compare',
    title: '消息队列选型',
    rootViewId: 'root',
    nodes: [
      {
        id: 'kafka',
        title: 'Kafka 日志流',
        summary: '高吞吐顺序写磁盘日志引擎，适合高并发事件流汇聚与回溯。',
        category: 'blue',
        icon: 'layers',
      },
      {
        id: 'redis',
        title: 'Redis Streams',
        summary: '内存级低延迟消费组队列，适合轻量即时任务与实时分发。',
        category: 'gold',
        icon: 'grid',
      },
      {
        id: 'rabbit',
        title: 'RabbitMQ',
        summary: '强路由交换机与死信队列语义，适合复杂业务路由分发场景。',
        category: 'terra',
        icon: 'branch',
      },
      {
        id: 'judge',
        title: '延迟与吞吐权衡',
        summary: '按毫秒级延迟还是百万级吞吐选择主队列并配套死信重试。',
        category: 'plum',
        icon: 'idea',
      },
    ],
    views: [
      {
        id: 'root',
        title: '选型对比',
        parentViewId: null,
        groups: [
          { id: 'cands', title: '1. 候选引擎', number: '1', category: 'blue' },
          { id: 'criteria', title: '2. 决策依据', number: '2', category: 'gold' },
        ],
        occurrences: [
          { nodeId: 'kafka', groupId: 'cands' },
          { nodeId: 'redis', groupId: 'cands' },
          { nodeId: 'rabbit', groupId: 'cands' },
          { nodeId: 'judge', groupId: 'criteria' },
        ],
        relationIds: ['s1', 's2'],
      },
    ],
    relations: [
      { id: 's1', fromNodeId: 'kafka', toNodeId: 'redis', type: 'supplement', label: '吞吐延迟' },
      { id: 's2', fromNodeId: 'rabbit', toNodeId: 'judge', type: 'supplement' },
    ],
  }

  const t1 = computeTier1Metrics(theoryMap, theoryNotes)
  assert.equal(t1.silentBadPlots, 0)
  assert.equal(t1.invalidKatexCount, 0)
  assert.equal(t1.healthyViewRatio, 1)
  assert.equal(t1.healthyGroupRatio, 1)
  assert.equal(t1.cardFitRatio, 1)
  assert.equal(t1.edgeLabelFitRatio, 1)
  assert.equal(t1.parentNoteCoverage, 1)
  assert.ok(t1.distinctIconCount >= 4)
  assert.equal(t1.warnings.length, 0)

  // 跨题材多样性组合 vs 套壳同质模板组合
  const diverseReport = computeTier3BatchReport([
    { map: theoryMap, notes: theoryNotes },
    { map: comparisonMap, notes: {} },
  ])
  assert.equal(diverseReport.boilerplateHeadingRate, 0)
  assert.ok(diverseReport.crossGenreDispersion > 2, `期望高离散度，实际=${diverseReport.crossGenreDispersion}`)

  const cloneBoilerplate = (id: string): KnowledgeMap => ({
    ...comparisonMap,
    id,
    views: [
      {
        ...comparisonMap.views[0],
        groups: [
          { id: 'g1', title: '1. 概述', number: '1', category: 'blue' },
          { id: 'g2', title: '2. 核心原理', number: '2', category: 'sage' },
        ],
        occurrences: [
          { nodeId: 'kafka', groupId: 'g1' },
          { nodeId: 'redis', groupId: 'g1' },
          { nodeId: 'rabbit', groupId: 'g2' },
          { nodeId: 'judge', groupId: 'g2' },
        ],
      },
    ],
  })
  const templateReport = computeTier3BatchReport([
    { map: cloneBoilerplate('tpl-1'), notes: {} },
    { map: cloneBoilerplate('tpl-2'), notes: {} },
  ])
  assert.equal(templateReport.boilerplateHeadingRate, 1)
  assert.equal(templateReport.crossGenreDispersion, 0)

  // CLI: scripts/eval-mindmap.mjs --json
  const tmpWs = await mkdtemp(join(tmpdir(), 'dsh-eval-cli-'))
  try {
    const dir1 = join(tmpWs, 'dsh-knowledge-maps', 'map-theory')
    const dir2 = join(tmpWs, 'dsh-knowledge-maps', 'map-compare')
    await mkdir(join(dir1, 'notes'), { recursive: true })
    await mkdir(dir2, { recursive: true })
    await writeFile(join(dir1, 'map.json'), JSON.stringify(theoryMap), 'utf8')
    await writeFile(join(dir1, 'notes', 'loss.md'), theoryNotes.loss, 'utf8')
    await writeFile(join(dir2, 'map.json'), JSON.stringify(comparisonMap), 'utf8')

    const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
    const cliOut = execFileSync(
      process.execPath,
      ['--experimental-strip-types', join(repoRoot, 'scripts', 'eval-mindmap.mjs'), tmpWs, '--json'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    const parsed = JSON.parse(cliOut)
    assert.equal(parsed.maps.length, 2)
    assert.equal(parsed.tier3.mapCount, 2)
    assert.equal(parsed.tier3.boilerplateHeadingRate, 0)
    assert.ok(parsed.tier3.crossGenreDispersion > 2)
  } finally {
    await rm(tmpWs, { recursive: true, force: true })
  }
})
