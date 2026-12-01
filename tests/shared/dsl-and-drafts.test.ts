import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DRAFTS_ROOT,
  extractDslTopic,
  formatDraftDirName,
  parseDraftRelativePath,
  validateDraftDirName,
} from '../../src/shared/draft-paths.ts'
import { assertNoteTargetNodes, diffMapToChanges, formatAtlasDsl, parseAtlasDsl } from '../../src/shared/dsl.ts'
import type { KnowledgeMap } from '../../src/shared/map-types.ts'
import { validateMap } from '../../src/shared/validate-map.ts'
import { candidate } from '../../src/server/tools/candidate.ts'

test('draft-paths：YYYYMMDD-<主题> 命名生成、冲突递增与特殊字符清洗', () => {
  const fixedDate = new Date(2026, 10, 29) // 2026-11-29
  assert.equal(formatDraftDirName('化工原理第六章·蒸馏', fixedDate), '20261129-化工原理第六章-蒸馏')
  assert.equal(
    formatDraftDirName('化工原理第六章·蒸馏', fixedDate, ['20261129-化工原理第六章-蒸馏']),
    '20261129-化工原理第六章-蒸馏-2',
  )
  assert.equal(
    formatDraftDirName('化工原理第六章·蒸馏', fixedDate, [
      '20261129-化工原理第六章-蒸馏',
      '20261129-化工原理第六章-蒸馏-2',
    ]),
    '20261129-化工原理第六章-蒸馏-3',
  )
  // 大小写不敏感碰撞递增（Windows 兼容）
  assert.equal(
    formatDraftDirName('Distillation', fixedDate, ['20261129-distillation']),
    '20261129-Distillation-2',
  )
  // 过滤非法字符并截断 40 字符
  const dirty = formatDraftDirName('a<b>c:d"e/f\\g|h?i*j   ' + '字'.repeat(50), fixedDate)
  assert.ok(dirty.startsWith('20261129-'))
  assert.ok([...dirty.slice(9)].length <= 40)
  assert.equal(validateDraftDirName(dirty).ok, true)
  // 全非法或空白回退 untitled
  assert.equal(formatDraftDirName('   ???///   ', fixedDate), '20261129-untitled')
  assert.equal(formatDraftDirName('CON', fixedDate), '20261129-untitled')
  assert.equal(formatDraftDirName('a1b2c3d4-e5f6-7890-abcd-ef1234567890', fixedDate), '20261129-untitled')

  // extractDslTopic 优先 # 标题，回退首个 view 标题
  assert.equal(extractDslTopic('# 化工原理第六章·蒸馏\n## view root | 总览'), '化工原理第六章·蒸馏')
  assert.equal(extractDslTopic('## view root | 传热总览\n- a 节点'), '传热总览')
  assert.equal(extractDslTopic('坏文本', '默认标题'), '默认标题')
})

test('draft-paths：防乱码校验精确拒绝 UUID/十六进制/混排随机串，同时放行可读英文与中文名', () => {
  // 合法样例
  assert.equal(validateDraftDirName('20261129-化工原理第六章-蒸馏').ok, true)
  assert.equal(validateDraftDirName('20261129-化工原理第六章-蒸馏-2').ok, true)
  assert.equal(validateDraftDirName('20261129-distillation-chapter-06').ok, true)
  assert.equal(validateDraftDirName('20261129-cache-architecture-design').ok, true)

  // 非法样例
  assert.equal(validateDraftDirName('no-date-prefix').ok, false)
  assert.equal(validateDraftDirName('20260230-bad-date').ok, false)
  assert.equal(validateDraftDirName('20261129-550e8400-e29b-41d4-a716-446655440000').ok, false)
  assert.equal(validateDraftDirName('20261129-a1b2c3d4e5f6').ok, false)
  assert.equal(validateDraftDirName('20261129-topic-deadbeef1234').ok, false)
  assert.equal(validateDraftDirName('20261129-k9m2p4q7r1s8t3v6').ok, false)
  assert.equal(validateDraftDirName('20261129-topic.').ok, false)
})

test('draft-paths：严格限定 .drafts/<合规子目录>/ 路径边界', () => {
  const ws = 'C:\\Users\\Xiao\\workspace'
  const okRel = parseDraftRelativePath(`${DRAFTS_ROOT}/20261129-蒸馏/map.atlas.md`, ws)
  assert.equal(okRel.ok, true)
  if (okRel.ok) {
    assert.equal(okRel.value.draftDir, `${DRAFTS_ROOT}/20261129-蒸馏`)
    assert.equal(okRel.value.relativePath, `${DRAFTS_ROOT}/20261129-蒸馏/map.atlas.md`)
  }

  const okAbs = parseDraftRelativePath('C:\\Users\\Xiao\\workspace\\dsh-knowledge-maps\\.drafts\\20261129-蒸馏\\notes', ws)
  assert.equal(okAbs.ok, true)

  // 越出 .drafts 或含 ..
  assert.equal(parseDraftRelativePath('notes/a.md', ws).ok, false)
  assert.equal(parseDraftRelativePath('dsh-knowledge-maps/map-1/map.json', ws).ok, false)
  assert.equal(parseDraftRelativePath(`${DRAFTS_ROOT}/20261129-蒸馏/../../secret.md`, ws).ok, false)
  assert.equal(parseDraftRelativePath('D:\\other\\dsh-knowledge-maps\\.drafts\\20261129-蒸馏\\map.atlas.md', ws).ok, false)
  assert.equal(parseDraftRelativePath(`${DRAFTS_ROOT}/20261129-蒸馏`, ws).ok, false)

  // 子目录名为随机乱码
  const badName = parseDraftRelativePath(`${DRAFTS_ROOT}/20261129-a1b2c3d4e5f6/map.atlas.md`, ws)
  assert.equal(badName.ok, false)
  if (!badName.ok) assert.equal(badName.code, 'invalid_data')
})

test('dsl：3 层子图、标题中转义 |、多行摘要、空分组与跨视图 @nodeId 无损往返', () => {
  const original: KnowledgeMap = {
    schemaVersion: 1,
    id: 'map-roundtrip',
    title: '无损往返验证图',
    rootViewId: 'overview',
    nodes: [
      {
        id: 'n1',
        title: 'A | B 管道节点',
        summary: '第一行摘要\n\n第三行含 | 竖线与公式 $x^2$',
        category: 'blue',
        icon: 'formula',
        childViewId: 'sub-1',
      },
      {
        id: 'n2',
        title: '共享参考节点',
        summary: '',
        category: 'sage',
        icon: 'book',
      },
      {
        id: 'n3',
        title: '二级模块',
        summary: '位于 sub-1 并继续下钻',
        category: 'plum',
        icon: 'layers',
        childViewId: 'sub-2',
      },
      {
        id: 'n4',
        title: '三级细项',
        summary: '位于三级子图 sub-2',
        category: 'gold',
        icon: 'target',
      },
    ],
    views: [
      {
        id: 'overview',
        title: '总览视图',
        parentViewId: null,
        groups: [
          { id: 'g1', title: '核心组', number: '1', category: 'blue' },
          { id: 'g-empty', title: '预留空分组', number: '2', category: 'terra' },
        ],
        occurrences: [
          { nodeId: 'n1', groupId: 'g1' },
          { nodeId: 'n2', groupId: 'g1' },
        ],
        relationIds: ['r1'],
      },
      {
        id: 'sub-1',
        title: '二级子图',
        parentViewId: 'overview',
        centerNodeId: 'n1',
        groups: [],
        occurrences: [{ nodeId: 'n3' }, { nodeId: 'n2' }],
        relationIds: ['r2'],
      },
      {
        id: 'sub-2',
        title: '三级子图',
        parentViewId: 'sub-1',
        centerNodeId: 'n3',
        groups: [],
        occurrences: [{ nodeId: 'n4' }],
        relationIds: [],
      },
    ],
    relations: [
      { id: 'r1', fromNodeId: 'n1', toNodeId: 'n2', type: 'dependency', label: '依赖' },
      { id: 'r2', fromNodeId: 'n2', toNodeId: 'n3', type: 'supplement' },
    ],
  }

  const dsl = formatAtlasDsl(original)
  assert.match(dsl, /A \\\| B 管道节点/)
  assert.match(dsl, /### group g-empty \| 2 \| 预留空分组 \[terra\]/)
  assert.match(dsl, /- @n2/)

  const parsed = parseAtlasDsl(dsl)
  const reconstructed: KnowledgeMap = { schemaVersion: 1, id: original.id, ...parsed.content }
  const checked = validateMap(reconstructed, original.id)
  assert.equal(checked.ok, true)
  assert.deepEqual(reconstructed, original)

  // 往返后的 diff 必须为空（零冗余变更）
  assert.deepEqual(diffMapToChanges(original, parsed.content), [])
})

test('dsl：diffMapToChanges 智能复用原关系 ID、支持 removeNoteIds 与新增带连线子图', () => {
  const current: KnowledgeMap = {
    schemaVersion: 1,
    id: 'map-diff',
    title: '原导图',
    rootViewId: 'root',
    nodes: [
      { id: 'a', title: '节点A', summary: '摘要A', category: 'blue', icon: 'book', notePath: 'notes/a.md' },
      { id: 'b', title: '节点B', summary: '摘要B', category: 'sage', icon: 'check' },
    ],
    views: [
      {
        id: 'root',
        title: '总览',
        parentViewId: null,
        groups: [],
        occurrences: [{ nodeId: 'a' }, { nodeId: 'b' }],
        relationIds: ['legacy-rel-id'],
      },
    ],
    relations: [{ id: 'legacy-rel-id', fromNodeId: 'a', toNodeId: 'b', type: 'dependency', label: '前置' }],
  }

  // 省略 [legacy-rel-id]，同时新增子图与子图内连线
  const editedDsl = [
    '# 原导图',
    '## view root | 总览',
    '- a [book, blue] 节点A -> sub:sub-a | 摘要A',
    '- b [check, sage] 节点B | 摘要B',
    '### edges',
    '- a -> b : 前置',
    '',
    '## view sub-a | A 的子图',
    '- c [target, gold] 子节点C | 摘要C',
    '- d [spark, gold] 子节点D | 摘要D',
    '### edges',
    '- c -> d',
  ].join('\n')

  const parsed = parseAtlasDsl(editedDsl)
  const changes = diffMapToChanges(current, parsed.content, {
    currentNotes: { a: '旧笔记', b: '' },
    removeNoteIds: ['a', 'b'], // a 有笔记应产生 remove_note；b 本无笔记应无操作跳过
  })

  // 原关系 ID 被复用，不产生 remove_relation
  assert.equal(changes.some(c => c.op === 'remove_relation'), false)
  // a 生成 remove_note，b 不生成 remove_note
  assert.deepEqual(
    changes.filter(c => c.op === 'remove_note'),
    [{ op: 'remove_note', nodeId: 'a' }],
  )
  // 新子图的连线通过 set_view_relations 绑定在 add_relation 之后
  const addRelIdx = changes.findIndex(c => c.op === 'add_relation')
  const setViewRelIdx = changes.findIndex(c => c.op === 'set_view_relations' && c.viewId === 'sub-a')
  assert.ok(addRelIdx >= 0 && setViewRelIdx > addRelIdx)

  // removeNoteIds 包含不存在的节点应报错
  assert.throws(
    () => diffMapToChanges(current, parsed.content, { currentNotes: {}, removeNoteIds: ['missing'] }),
    /不存在/,
  )
})

test('SC-002：35 节点 3 层子图导图 DSL 字符数少于等价完整 JSON 的 45%', () => {
  const nodes: KnowledgeMap['nodes'] = []
  const views: KnowledgeMap['views'] = [
    { id: 'overview', title: '系统总览', parentViewId: null, groups: [], occurrences: [], relationIds: [] },
  ]
  const relations: KnowledgeMap['relations'] = []

  // 5 个一级模块，每个挂一个二级子图，每个二级子图含 5 个节点，首节点再挂一个三级子图含 2 个节点（总计 5 + 25 + 10 = 40 节点，取 35 节点）
  for (let m = 1; m <= 5; m++) {
    const modId = `mod-${m}`
    const subId = `sub-${m}`
    nodes.push({
      id: modId,
      title: `核心模块 ${m}`,
      summary: `负责第 ${m} 阶段的数据校验、转换与边界约束输出`,
      category: 'blue',
      icon: 'layers',
      childViewId: subId,
    })
    views[0].occurrences.push({ nodeId: modId })
    if (m > 1) {
      const relId = `r-mod-${m - 1}-${m}`
      relations.push({ id: relId, fromNodeId: `mod-${m - 1}`, toNodeId: modId, type: 'dependency' })
      views[0].relationIds.push(relId)
    }

    const subView: KnowledgeMap['views'][number] = {
      id: subId,
      title: `模块 ${m} 子图`,
      parentViewId: 'overview',
      centerNodeId: modId,
      groups: [{ id: `g-${m}`, title: `阶段 ${m} 细项`, number: '1', category: 'sage' }],
      occurrences: [],
      relationIds: [],
    }
    for (let k = 1; k <= 4; k++) {
      const childId = `m${m}-item-${k}`
      const l3Id = k === 1 ? `sub-${m}-deep` : undefined
      nodes.push({
        id: childId,
        title: `子项 ${m}.${k}`,
        summary: `执行第 ${m}.${k} 步核验并输出可观测指标`,
        category: 'sage',
        icon: l3Id ? 'layers' : 'book',
        ...(l3Id ? { childViewId: l3Id } : {}),
      })
      subView.occurrences.push({ nodeId: childId, groupId: `g-${m}` })
      if (k > 1) {
        const relId = `r-${m}-${k - 1}-${k}`
        relations.push({ id: relId, fromNodeId: `m${m}-item-${k - 1}`, toNodeId: childId, type: 'dependency' })
        subView.relationIds.push(relId)
      }
      if (l3Id) {
        const deepView: KnowledgeMap['views'][number] = {
          id: l3Id,
          title: `三级子图 ${m}`,
          parentViewId: subId,
          centerNodeId: childId,
          groups: [],
          occurrences: [],
          relationIds: [],
        }
        for (let d = 1; d <= 2; d++) {
          const deepId = `m${m}-deep-${d}`
          nodes.push({
            id: deepId,
            title: `细粒度步骤 ${m}.${d}`,
            summary: `完成边界判定与异常处理 ${m}.${d}`,
            category: 'gold',
            icon: 'target',
          })
          deepView.occurrences.push({ nodeId: deepId })
        }
        const deepRel = `r-deep-${m}`
        relations.push({ id: deepRel, fromNodeId: `m${m}-deep-1`, toNodeId: `m${m}-deep-2`, type: 'supplement' })
        deepView.relationIds.push(deepRel)
        views.push(deepView)
      }
    }
    views.push(subView)
  }

  assert.equal(nodes.length, 35)
  const map: KnowledgeMap = {
    schemaVersion: 1,
    id: 'map-bench-35',
    title: '三十五节点三层子图基准',
    rootViewId: 'overview',
    nodes,
    views,
    relations,
  }
  const dsl = formatAtlasDsl(map)
  const fullJson = JSON.stringify(
    { title: map.title, rootViewId: map.rootViewId, nodes: map.nodes, views: map.views, relations: map.relations },
    null,
    2,
  )
  const ratio = dsl.length / fullJson.length
  assert.ok(ratio < 0.45, `期望 DSL 字符数 < 45% 完整 JSON，实际 ${(ratio * 100).toFixed(1)}% (${dsl.length}/${fullJson.length})`)
})

test('candidate 与 diffMapToChanges：支持解除已有子图关联及在原图上直接删减子图', () => {
  const current: KnowledgeMap = {
    schemaVersion: 1,
    id: 'map-prune-sub',
    title: '多子图导图',
    rootViewId: 'root',
    nodes: [
      { id: 'm1', title: '模块1', summary: '保留', category: 'blue', icon: 'layers', childViewId: 'sub1' },
      { id: 'm2', title: '模块2', summary: '精简删子图', category: 'blue', icon: 'layers', childViewId: 'sub2' },
      { id: 'm3', title: '模块3', summary: '仅解绑子图', category: 'blue', icon: 'layers', childViewId: 'sub3' },
      { id: 's1', title: '子1', summary: 's1', category: 'sage', icon: 'book' },
      { id: 's2', title: '子2', summary: 's2', category: 'sage', icon: 'book', childViewId: 'sub2a' },
      { id: 's2a', title: '孙2a', summary: 's2a', category: 'gold', icon: 'book' },
      { id: 's3', title: '子3', summary: 's3', category: 'sage', icon: 'book' },
    ],
    views: [
      {
        id: 'root',
        title: '总览',
        parentViewId: null,
        groups: [],
        occurrences: [{ nodeId: 'm1' }, { nodeId: 'm2' }, { nodeId: 'm3' }],
        relationIds: [],
      },
      {
        id: 'sub1',
        title: '子图1',
        parentViewId: 'root',
        centerNodeId: 'm1',
        groups: [],
        occurrences: [{ nodeId: 's1' }],
        relationIds: [],
      },
      {
        id: 'sub2',
        title: '子图2',
        parentViewId: 'root',
        centerNodeId: 'm2',
        groups: [],
        occurrences: [{ nodeId: 's2' }],
        relationIds: [],
      },
      {
        id: 'sub2a',
        title: '孙图2a',
        parentViewId: 'sub2',
        centerNodeId: 's2',
        groups: [],
        occurrences: [{ nodeId: 's2a' }],
        relationIds: [],
      },
      {
        id: 'sub3',
        title: '子图3',
        parentViewId: 'root',
        centerNodeId: 'm3',
        groups: [],
        occurrences: [{ nodeId: 's3' }],
        relationIds: [],
      },
    ],
    relations: [],
  }

  // 直接把 sub2（含嵌套 sub2a）删除，同时仅解除 m3 -> sub:sub3 关联但保留视图 sub3
  const editedDsl = [
    '# 多子图导图',
    '## view root | 总览',
    '- m1 [layers, blue] 模块1 -> sub:sub1 | 保留',
    '- m2 [book, blue] 模块2 | 精简删子图',
    '- m3 [book, blue] 模块3 | 仅解绑子图',
    '',
    '## view sub1 | 子图1 (parent: root, center: m1)',
    '- s1 [book, sage] 子1 | s1',
    '',
    '## view sub3 | 子图3',
    '- s3 [book, sage] 子3 | s3',
  ].join('\n')

  const parsed = parseAtlasDsl(editedDsl)
  const changes = diffMapToChanges(current, parsed.content)
  const result = candidate({ map: current, notes: {}, fingerprint: 'fp-1' }, changes)

  assert.deepEqual(
    result.map.views.map(v => v.id),
    ['root', 'sub1', 'sub3'],
  )
  assert.equal(result.map.nodes.find(n => n.id === 'm1')?.childViewId, 'sub1')
  assert.equal(result.map.nodes.find(n => n.id === 'm2')?.childViewId, undefined)
  assert.equal(result.map.nodes.find(n => n.id === 'm3')?.childViewId, undefined)
  assert.equal(result.map.views.find(v => v.id === 'sub3')?.centerNodeId, undefined)

  // 未显式解除原关联时，直接把已有子图绑定到另一非空子图仍须拦截
  assert.throws(
    () => candidate({ map: current, notes: {}, fingerprint: 'fp-1' }, [{ op: 'set_child_view', nodeId: 'm1', viewId: 'sub2' }]),
    /已有子图必须复用；先显式解除原关联/,
  )
})

test('parseAtlasDsl(requireBoundSubgraphs) 一次拦截全部未绑定入口节点的非根子图', () => {
  const orphanDsl = [
    '# 秒杀系统',
    '## view overview | 总览',
    '### group entry | 1. 入口 [blue]',
    '- lua [formula] 原子扣减 | 说明',
    '- mq [arrows] 异步削峰 | 说明',
    '',
    '## view lua-detail | 扣减子图',
    '- s1 [book] 细节1 | 细节',
    '',
    '## view order-flow | 下单子图',
    '- s2 [book] 细节2 | 细节',
  ].join('\n')

  assert.throws(
    () => parseAtlasDsl(orphanDsl, { requireBoundSubgraphs: true }),
    (err: any) => {
      assert.equal(err.code, 'invalid_data')
      assert.match(err.message, /lua-detail（第 7 行）/)
      assert.match(err.message, /order-flow（第 10 行）/)
      assert.equal(err.diagnostics.length, 2)
      assert.deepEqual(err.diagnostics.map((d: any) => d.code), ['unbound_subgraph', 'unbound_subgraph'])
      return true
    },
  )

  const boundDsl = orphanDsl
    .replace('- lua [formula] 原子扣减 | 说明', '- lua [formula] 原子扣减 -> sub:lua-detail | 说明')
    .replace('## view order-flow | 下单子图', '## view order-flow | 下单子图 (of mq)')
  const parsed = parseAtlasDsl(boundDsl, { requireBoundSubgraphs: true })
  assert.equal(parsed.content.views.find(v => v.id === 'lua-detail')?.centerNodeId, 'lua')
  assert.equal(parsed.content.views.find(v => v.id === 'order-flow')?.centerNodeId, 'mq')
})

test('assertNoteTargetNodes 一次汇总全部非法笔记文件名并识别视图/分组 ID 误用', () => {
  const parsed = parseAtlasDsl([
    '# 测试导图',
    '## view overview | 总览',
    '### group entry | 1. 入口 [blue]',
    '- gw [arrows] 网关 | 入口限流',
    '- lua [formula] 扣减 | 原子预扣',
  ].join('\n'))

  assert.throws(
    () => assertNoteTargetNodes(['gw', 'overview', 'entry', 'ghost'], parsed.content),
    (err: any) => {
      assert.equal(err.code, 'invalid_data')
      assert.match(err.message, /overview（视图 ID/)
      assert.match(err.message, /entry（分组 ID/)
      assert.match(err.message, /ghost（不存在的节点 ID/)
      assert.match(err.message, /有效节点 ID：gw, lua/)
      assert.equal(err.diagnostics.length, 3)
      assert.deepEqual(
        err.diagnostics.map((d: any) => d.path),
        ['notes/overview.md', 'notes/entry.md', 'notes/ghost.md'],
      )
      return true
    },
  )
})
