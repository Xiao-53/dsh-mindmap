import {
  assertNoteTargetNodes,
  extractPartialDirectiveViewIds,
  parseAtlasDsl,
  type DslMapContent,
  type ParsedAtlasDsl,
} from '../../shared/dsl.ts'
import { digest } from '../../shared/fingerprint.ts'
import { planLegacyMapMigration } from '../../shared/legacy-migrate.ts'
import {
  collectWarningsWithContext,
  type InspectionMode,
  type WarningInspectionContext,
  type WarningReport,
} from '../../shared/map-quality.ts'
import type {
  Diagnostic,
  KnowledgeMap,
  KnowledgeNode,
  MapLayout,
  MapSnapshot,
  Relation,
  View,
} from '../../shared/map-types.ts'
import { noteVisuals } from '../../shared/note-markdown.ts'
import { insertAnchoredNote, type NoteAnchor, type NoteInsertKind } from '../../shared/note-position.ts'
import { isValidNormalizedPlot } from '../../shared/note-visual.ts'
import { validateMap } from '../../shared/validate-map.ts'
import { normalizeNotePathKey } from '../../shared/workspace-path.ts'
import { AtlasError } from '../map-files.ts'

const formatJson = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const hashJson = (value: unknown) => digest(new TextEncoder().encode(JSON.stringify(value)))

export interface CreateProposalInput {
  mapId: string
  dslText: string
  notes?: Record<string, string>
  hasNotesDir: boolean
}

export interface CompiledCreateProposal {
  map: KnowledgeMap
  notes: Record<string, string>
  files: Map<string, string | null>
  affectedIds: string[]
  removals: string[]
  writtenNotesCount: number
  removedNotesCount: number
  warningReport: WarningReport
}

export interface ApplyInsertNoteInput {
  nodeId: string
  anchor: NoteAnchor
  kind: NoteInsertKind
  markdown: string
}

export interface ApplyProposalInput {
  snapshot: MapSnapshot
  dslText?: string
  viewIds?: readonly string[]
  notesUpdates?: Record<string, string>
  hasNotesDir: boolean
  removeNoteIds?: readonly string[]
  insertNote?: ApplyInsertNoteInput
}

export interface CompiledApplyProposal {
  noChange: boolean
  map: KnowledgeMap
  notes: Record<string, string>
  files: Map<string, string | null>
  affectedIds: string[]
  removals: string[]
  writtenNotesCount: number
  removedNotesCount: number
  previewRequestHash: string
  newAnchoredPath?: string
  warningReport: WarningReport
}

/** 仅当存在至少 1 条软告警时附加 `warnings`（及截断时的 `warningsTruncated`），零告警省略该字段。 */
export function withWarningFields<T extends Record<string, unknown>>(payload: T, report: WarningReport): T {
  if (report.warnings.length === 0) return payload
  return {
    ...payload,
    warnings: report.warnings,
    ...(report.warningsTruncated ? { warningsTruncated: report.warningsTruncated } : {}),
  }
}

/**
 * 统一校验候选笔记中的所有视觉块（`dsh-plot` 与 `dsh-svg`）。
 * 历史坏块未改动时允许原样读写；新增或修改出的无效图块汇总全部精确行号诊断并阻断本次提交。
 * 返回被移除的视觉块描述列表，用于删除预览确认。
 */
export function validateCandidateVisuals(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
  map: KnowledgeMap,
): string[] {
  const removals: string[] = []
  const diagnostics: Diagnostic[] = []

  for (const nodeId of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const previousText = Object.hasOwn(before, nodeId) ? before[nodeId] : ''
    const nextText = Object.hasOwn(after, nodeId) ? after[nodeId] : ''
    if (previousText === nextText) continue

    const previous = noteVisuals(previousText)
    const next = noteVisuals(nextText)
    const errorKey = (visual: (typeof previous)[number]) => JSON.stringify([visual.error, visual.source])

    const priorErrors = new Map<string, number>()
    for (const visual of previous) {
      if (visual.error) {
        const key = errorKey(visual)
        priorErrors.set(key, (priorErrors.get(key) ?? 0) + 1)
      }
    }

    const notePath = map.nodes.find(node => node.id === nodeId)?.notePath ?? `notes/${nodeId}.md`
    for (const visual of next) {
      if (!visual.error) continue
      const key = errorKey(visual)
      const count = priorErrors.get(key) ?? 0
      if (!count) {
        const line = visual.diagnostics?.[0]?.line ?? visual.startLine
        diagnostics.push({
          path: line ? `${notePath}:${line}` : notePath,
          code: visual.visualKind === 'svg' ? 'invalid_svg' : 'invalid_plot',
          message: visual.id ? `图块 ${visual.id}：${visual.error}` : visual.error,
        })
      } else {
        priorErrors.set(key, count - 1)
      }
    }

    const remainingIds = new Map<string, number>()
    for (const { id } of next) {
      if (id) remainingIds.set(id, (remainingIds.get(id) ?? 0) + 1)
    }
    for (const visual of previous) {
      if (!visual.id) continue
      const count = remainingIds.get(visual.id) ?? 0
      if (!count) removals.push(`图块 ${nodeId}/${visual.id}`)
      else remainingIds.set(visual.id, count - 1)
    }
    for (const [key, count] of priorErrors) {
      if (count && previous.some(visual => !visual.id && errorKey(visual) === key)) {
        removals.push(`笔记 ${nodeId} 中的无效图块 × ${count}`)
      }
    }
  }

  if (diagnostics.length > 0) {
    throw new AtlasError('invalid_data', '图块候选无效', diagnostics)
  }

  return [...new Set(removals)]
}

function relationSignature(rel: Pick<Relation, 'fromNodeId' | 'toNodeId' | 'type' | 'label'>): string {
  return JSON.stringify([rel.fromNodeId, rel.toNodeId, rel.type, rel.label ?? ''])
}

/**
 * 若 DSL 省略 `[relId]` 但端点/类型/标签与现有关系一致，自动复用原关系 ID，避免误报删除；
 * 同时确保自动生成的新关系 ID 不与保留集合中的已有 ID 冲突。
 */
function alignRelationsWithBaseline(
  beforeRelations: readonly Relation[],
  parsedRelations: readonly Relation[],
  parsedViews: View[],
  reservedIds: ReadonlySet<string>,
): Relation[] {
  const cloned = parsedRelations.map(r => ({ ...r }))
  const beforeById = new Map(beforeRelations.map(r => [r.id, r]))
  const matchedBeforeIds = new Set<string>()
  const usedIds = new Set<string>(reservedIds)

  for (const r of cloned) {
    if (beforeById.has(r.id)) {
      matchedBeforeIds.add(r.id)
      usedIds.add(r.id)
    }
  }

  const idRemap = new Map<string, string>()
  for (const r of cloned) {
    if (beforeById.has(r.id)) continue
    const sig = relationSignature(r)
    const reusable = beforeRelations.find(
      cr => !matchedBeforeIds.has(cr.id) && relationSignature(cr) === sig,
    )
    if (reusable) {
      idRemap.set(r.id, reusable.id)
      matchedBeforeIds.add(reusable.id)
      usedIds.add(reusable.id)
      r.id = reusable.id
      continue
    }
    if (usedIds.has(r.id)) {
      const base = r.id
      let suffix = 2
      let nextId = `${base}-${suffix}`
      while (usedIds.has(nextId)) {
        suffix++
        nextId = `${base}-${suffix}`
      }
      idRemap.set(r.id, nextId)
      r.id = nextId
    }
    usedIds.add(r.id)
  }

  if (idRemap.size > 0) {
    for (const v of parsedViews) {
      v.relationIds = v.relationIds.map(id => idRemap.get(id) ?? id)
    }
  }

  return cloned
}

function mergeFullDslIntoMap(
  beforeMap: KnowledgeMap,
  beforeNotes: Readonly<Record<string, string>>,
  parsed: ParsedAtlasDsl,
): { map: KnowledgeMap; notes: Record<string, string> } {
  const target: DslMapContent = structuredClone(parsed.content)
  if (target.rootViewId !== beforeMap.rootViewId) {
    throw new AtlasError(
      'invalid_data',
      `更新已有导图时根视图 ID 必须保持为 ${beforeMap.rootViewId}（当前 DSL 为 ${target.rootViewId}）`,
    )
  }

  const alignedRelations = alignRelationsWithBaseline(
    beforeMap.relations,
    target.relations,
    target.views,
    new Set(),
  )

  const beforeNodeById = new Map(beforeMap.nodes.map(n => [n.id, n]))
  const nextNodes: KnowledgeNode[] = target.nodes.map(tn => {
    const prev = beforeNodeById.get(tn.id)
    return {
      ...tn,
      ...(prev?.notePath ? { notePath: prev.notePath } : {}),
    }
  })

  const nextNotes: Record<string, string> = {}
  for (const node of nextNodes) {
    nextNotes[node.id] = Object.hasOwn(beforeNotes, node.id) ? beforeNotes[node.id] : ''
  }

  return {
    map: {
      schemaVersion: 1,
      id: beforeMap.id,
      title: target.title,
      rootViewId: target.rootViewId,
      nodes: nextNodes,
      views: target.views,
      relations: alignedRelations,
    },
    notes: nextNotes,
  }
}

function mergePartialDslIntoMap(
  beforeMap: KnowledgeMap,
  beforeNotes: Readonly<Record<string, string>>,
  parsed: ParsedAtlasDsl,
  scopeViewIds: readonly string[],
): { map: KnowledgeMap; notes: Record<string, string> } {
  const scopeSet = new Set(scopeViewIds)
  const beforeViewById = new Map(beforeMap.views.map(v => [v.id, v]))
  const missingScope = scopeViewIds.filter(id => !beforeViewById.has(id))
  if (missingScope.length > 0) {
    const validViewIds = beforeMap.views.map(v => v.id).join(', ')
    throw new AtlasError(
      'invalid_data',
      `viewIds 中包含不存在的视图 ID：${missingScope.join(', ')}。有效视图 ID：${validViewIds}`,
    )
  }

  const parsedTarget: DslMapContent = structuredClone(parsed.content)
  const parsedViewById = new Map(parsedTarget.views.map(v => [v.id, v]))

  // 防止局部 DSL 意外覆写未在 viewIds 中声明的既有视图
  const outOfScopeExisting = parsedTarget.views.filter(
    v => beforeViewById.has(v.id) && !scopeSet.has(v.id),
  )
  if (outOfScopeExisting.length > 0) {
    throw new AtlasError(
      'invalid_data',
      `局部更新 DSL 包含未在 viewIds 中声明的已有视图：${outOfScopeExisting.map(v => v.id).join(', ')}；请将其加入 viewIds 或省略 viewIds 进行整图更新`,
    )
  }

  if (scopeSet.has(beforeMap.rootViewId) && !parsedViewById.has(beforeMap.rootViewId)) {
    throw new AtlasError(
      'invalid_data',
      `局部更新不能删除根视图 ${beforeMap.rootViewId}`,
    )
  }

  const definedNodeIds = new Set(parsed.definedNodeIds)
  const parsedNodeById = new Map(parsedTarget.nodes.map(n => [n.id, n]))

  // 1. 保留未受影响视图，并用局部解析结果替换作用域视图与追加新增子图
  const mergedViews: View[] = []
  const deletedViewIds = new Set<string>()

  for (const bv of beforeMap.views) {
    if (!scopeSet.has(bv.id)) {
      mergedViews.push(structuredClone(bv))
      continue
    }
    const pv = parsedViewById.get(bv.id)
    if (!pv) {
      deletedViewIds.add(bv.id)
      continue
    }
    const explicitParent = parsed.explicitViewParents[bv.id]
    const explicitCenter = parsed.explicitViewCenters[bv.id]
    const parentViewId = explicitParent !== undefined ? explicitParent : bv.parentViewId

    let centerNodeId = pv.centerNodeId
    if (!centerNodeId && explicitCenter === undefined && bv.centerNodeId) {
      // 若原中心节点未在本次局部 DSL 中被重定义（即未显式解绑 -> sub:），则继承原中心节点绑定
      if (!definedNodeIds.has(bv.centerNodeId)) {
        centerNodeId = bv.centerNodeId
      }
    }

    mergedViews.push({
      id: pv.id,
      title: pv.title,
      parentViewId,
      ...(centerNodeId ? { centerNodeId } : {}),
      groups: pv.groups,
      occurrences: pv.occurrences,
      relationIds: pv.relationIds,
    })
  }

  for (const pv of parsedTarget.views) {
    if (!beforeViewById.has(pv.id)) {
      mergedViews.push(pv)
    }
  }

  const mergedViewById = new Map(mergedViews.map(v => [v.id, v]))

  // 2. 合并节点：未修改节点保留原样，已定义节点更新字段与子图关联，新节点追加
  const mergedNodeMap = new Map<string, KnowledgeNode>(
    beforeMap.nodes.map(n => [n.id, structuredClone(n)]),
  )

  for (const pn of parsedTarget.nodes) {
    const prev = mergedNodeMap.get(pn.id)
    if (!prev) {
      mergedNodeMap.set(pn.id, { ...pn })
      continue
    }
    const oldChildViewId = prev.childViewId
    const nextChildViewId = pn.childViewId
    const updated: KnowledgeNode = {
      id: prev.id,
      title: pn.title,
      summary: pn.summary,
      category: pn.category,
      icon: pn.icon,
      ...(prev.notePath ? { notePath: prev.notePath } : {}),
      ...(nextChildViewId ? { childViewId: nextChildViewId } : {}),
    }
    mergedNodeMap.set(pn.id, updated)

    // 若节点显式解除了对某已有子图的绑定，同步清空该子图上的 centerNodeId
    if (oldChildViewId && oldChildViewId !== nextChildViewId) {
      const oldSub = mergedViewById.get(oldChildViewId)
      if (oldSub && oldSub.centerNodeId === prev.id) {
        delete oldSub.centerNodeId
      }
    }
    if (nextChildViewId) {
      const targetSub = mergedViewById.get(nextChildViewId)
      if (targetSub) {
        if (targetSub.centerNodeId && targetSub.centerNodeId !== prev.id) {
          throw new AtlasError(
            'invalid_data',
            `子图 ${nextChildViewId} 已被节点 ${targetSub.centerNodeId} 关联，请先解除原关联`,
          )
        }
        targetSub.centerNodeId = prev.id
      }
    }
  }

  // 若局部 DSL 中某新增/修改视图通过 `(of <nodeId>)` / `(center: <nodeId>)` 绑定到未在局部重定义的既有节点，同步补全 childViewId
  for (const v of mergedViews) {
    if (!v.centerNodeId) continue
    const centerNode = mergedNodeMap.get(v.centerNodeId)
    if (!centerNode) continue
    if (centerNode.childViewId && centerNode.childViewId !== v.id) {
      throw new AtlasError(
        'invalid_data',
        `节点 ${centerNode.id} 已关联其他子图 ${centerNode.childViewId}`,
      )
    }
    centerNode.childViewId = v.id
  }

  // 若作用域内有视图被删除，解除指向该已删视图的 childViewId
  if (deletedViewIds.size > 0) {
    for (const node of mergedNodeMap.values()) {
      if (node.childViewId && deletedViewIds.has(node.childViewId)) {
        delete node.childViewId
      }
    }
  }

  // 3. 清理仅存在于作用域视图中、编辑后在全图任何视图均无出现位置的孤儿节点
  const nodesPreviouslyInScope = new Set<string>()
  for (const id of scopeSet) {
    const bv = beforeViewById.get(id)
    if (!bv) continue
    for (const occ of bv.occurrences) nodesPreviouslyInScope.add(occ.nodeId)
  }
  const nodesAfterInAnyView = new Set<string>()
  const activeCenterNodeIds = new Set<string>()
  for (const v of mergedViews) {
    for (const occ of v.occurrences) nodesAfterInAnyView.add(occ.nodeId)
    if (v.centerNodeId) activeCenterNodeIds.add(v.centerNodeId)
  }

  for (const nodeId of nodesPreviouslyInScope) {
    if (nodesAfterInAnyView.has(nodeId) || parsedNodeById.has(nodeId)) continue
    const node = mergedNodeMap.get(nodeId)
    if (!node) continue
    if (node.childViewId && mergedViewById.has(node.childViewId)) {
      throw new AtlasError(
        'invalid_data',
        `节点 ${nodeId} 仍关联子图 ${node.childViewId}，请先处理关联子图再删除节点`,
      )
    }
    if (activeCenterNodeIds.has(nodeId)) {
      throw new AtlasError(
        'invalid_data',
        `节点 ${nodeId} 仍是某存活子图的中心节点，请先处理关联子图再删除节点`,
      )
    }
    mergedNodeMap.delete(nodeId)
  }

  // 4. 合并关系：保留未受影响视图的关系，对齐局部视图关系 ID 并清理作用域内失效关系
  const untouchedRelIds = new Set<string>()
  for (const v of mergedViews) {
    if (scopeSet.has(v.id) || !beforeViewById.has(v.id)) continue
    for (const rid of v.relationIds) untouchedRelIds.add(rid)
  }
  const parsedViewsInMerged = mergedViews.filter(v => scopeSet.has(v.id) || !beforeViewById.has(v.id))
  const alignedParsedRels = alignRelationsWithBaseline(
    beforeMap.relations,
    parsedTarget.relations,
    parsedViewsInMerged,
    untouchedRelIds,
  )

  const mergedRelById = new Map<string, Relation>()
  for (const br of beforeMap.relations) {
    if (untouchedRelIds.has(br.id)) {
      mergedRelById.set(br.id, structuredClone(br))
    }
  }
  for (const pr of alignedParsedRels) {
    mergedRelById.set(pr.id, pr)
  }
  // 仅保留在合并后至少被一个视图引用（或原图中无视图引用且两端仍存活）的关系
  const referencedRelIds = new Set<string>(mergedViews.flatMap(v => v.relationIds))
  const beforeReferencedRelIds = new Set<string>(beforeMap.views.flatMap(v => v.relationIds))
  const finalRelations: Relation[] = []
  for (const br of beforeMap.relations) {
    if (referencedRelIds.has(br.id) && mergedRelById.has(br.id)) {
      finalRelations.push(mergedRelById.get(br.id)!)
      mergedRelById.delete(br.id)
    } else if (
      !beforeReferencedRelIds.has(br.id) &&
      mergedNodeMap.has(br.fromNodeId) &&
      mergedNodeMap.has(br.toNodeId)
    ) {
      finalRelations.push(structuredClone(br))
      mergedRelById.delete(br.id)
    }
  }
  for (const pr of alignedParsedRels) {
    if (referencedRelIds.has(pr.id) && mergedRelById.has(pr.id)) {
      finalRelations.push(mergedRelById.get(pr.id)!)
      mergedRelById.delete(pr.id)
    }
  }

  const nextNodes = [...mergedNodeMap.values()]
  const nextNotes: Record<string, string> = {}
  for (const node of nextNodes) {
    nextNotes[node.id] = Object.hasOwn(beforeNotes, node.id) ? beforeNotes[node.id] : ''
  }

  return {
    map: {
      schemaVersion: 1,
      id: beforeMap.id,
      title: parsed.hasExplicitTitle ? parsedTarget.title : beforeMap.title,
      rootViewId: beforeMap.rootViewId,
      nodes: nextNodes,
      views: mergedViews,
      relations: finalRelations,
    },
    notes: nextNotes,
  }
}

function applyNoteMutations(
  map: KnowledgeMap,
  notes: Record<string, string>,
  notesUpdates?: Readonly<Record<string, string>>,
  removeNoteIds?: readonly string[],
): { userTouchedNoteIds: Set<string>; writtenNotesCount: number; removedNotesCount: number } {
  const removeSet = new Set(removeNoteIds ?? [])
  const nodeById = new Map(map.nodes.map(n => [n.id, n]))
  const userTouchedNoteIds = new Set<string>()
  let writtenNotesCount = 0
  let removedNotesCount = 0

  if (notesUpdates) {
    assertNoteTargetNodes(Object.keys(notesUpdates), map)
    for (const [nodeId, markdown] of Object.entries(notesUpdates)) {
      if (removeSet.has(nodeId)) {
        throw new AtlasError('invalid_data', `节点 ${nodeId} 不能同时出现在 notesDir 与 removeNoteIds 中`)
      }
      if (!markdown.trim()) {
        throw new AtlasError('invalid_data', `节点 ${nodeId} 的笔记正文不能为空；如需清空请改用 removeNoteIds`)
      }
      const node = nodeById.get(nodeId)!
      const prevText = notes[nodeId] ?? ''
      if (prevText === markdown && node.notePath) continue
      notes[nodeId] = markdown
      node.notePath ??= `notes/${nodeId}.md`
      userTouchedNoteIds.add(nodeId)
      writtenNotesCount++
    }
  }

  for (const nodeId of removeSet) {
    const node = nodeById.get(nodeId)
    if (!node) {
      throw new AtlasError('invalid_data', `要清空正文的节点不存在或已在本次结构变更中删除：${nodeId}`)
    }
    if (!node.notePath && !(notes[nodeId] ?? '')) continue
    notes[nodeId] = ''
    delete node.notePath
    userTouchedNoteIds.add(nodeId)
    removedNotesCount++
  }

  return { userTouchedNoteIds, writtenNotesCount, removedNotesCount }
}

interface SnapshotDiffResult {
  hasChanges: boolean
  affectedIds: string[]
  removals: string[]
  inspectionContext: WarningInspectionContext
}

function diffSnapshots(
  beforeMap: KnowledgeMap,
  beforeNotes: Readonly<Record<string, string>>,
  afterMap: KnowledgeMap,
  afterNotes: Readonly<Record<string, string>>,
  options: {
    mode: Exclude<InspectionMode, 'create'>
    hasNotesDir: boolean
    hasRemoveNotes: boolean
    notesUpdateCount: number
    userTouchedNoteIds: ReadonlySet<string>
    migratedNoteIds: ReadonlySet<string>
    insertNodeId?: string
  },
): SnapshotDiffResult {
  const affected = new Set<string>()
  const removals: string[] = []
  const touchedNodeIds = new Set<string>()
  const touchedNoteNodeIds = new Set<string>(options.userTouchedNoteIds)
  const touchedViewIds = new Set<string>()
  const touchedGroupKeys = new Set<string>()
  const touchedRelationIds = new Set<string>()

  const beforeNodeById = new Map(beforeMap.nodes.map(n => [n.id, n]))
  const afterNodeById = new Map(afterMap.nodes.map(n => [n.id, n]))
  const beforeViewById = new Map(beforeMap.views.map(v => [v.id, v]))
  const afterViewById = new Map(afterMap.views.map(v => [v.id, v]))
  const beforeRelById = new Map(beforeMap.relations.map(r => [r.id, r]))
  const afterRelById = new Map(afterMap.relations.map(r => [r.id, r]))

  let hasChanges = beforeMap.title !== afterMap.title || beforeMap.rootViewId !== afterMap.rootViewId

  // 1. 节点增改删与笔记变更
  for (const an of afterMap.nodes) {
    const bn = beforeNodeById.get(an.id)
    if (!bn) {
      hasChanges = true
      affected.add(an.id)
      touchedNodeIds.add(an.id)
      if (an.childViewId) touchedViewIds.add(an.childViewId)
    } else {
      const metaChanged =
        bn.title !== an.title ||
        bn.summary !== an.summary ||
        bn.category !== an.category ||
        bn.icon !== an.icon ||
        (bn.childViewId ?? undefined) !== (an.childViewId ?? undefined)
      if (metaChanged) {
        hasChanges = true
        affected.add(an.id)
        touchedNodeIds.add(an.id)
        if (bn.childViewId !== an.childViewId) {
          if (an.childViewId) touchedViewIds.add(an.childViewId)
          if (bn.childViewId && afterViewById.has(bn.childViewId)) touchedViewIds.add(bn.childViewId)
        }
      }
      if ((bn.notePath ?? undefined) !== (an.notePath ?? undefined)) {
        hasChanges = true
        affected.add(an.id)
        if (bn.notePath && !an.notePath) {
          removals.push(`笔记 ${an.id}`)
        }
      }
    }
    const prevText = beforeNotes[an.id] ?? ''
    const nextText = afterNotes[an.id] ?? ''
    if (prevText !== nextText) {
      hasChanges = true
      affected.add(an.id)
    }
  }

  for (const bn of beforeMap.nodes) {
    if (afterNodeById.has(bn.id)) continue
    hasChanges = true
    affected.add(bn.id)
    removals.push(`节点 ${bn.id}`)
    if (bn.notePath) removals.push(`笔记 ${bn.id}`)
    for (const bv of beforeMap.views) {
      const occ = bv.occurrences.find(o => o.nodeId === bn.id)
      if (occ && afterViewById.has(bv.id)) {
        touchedViewIds.add(bv.id)
        if (occ.groupId) touchedGroupKeys.add(`${bv.id}/${occ.groupId}`)
      }
    }
  }

  // 2. 视图、分组、出现位置与视图级关系引用增改删（完整覆盖 delete_view！）
  for (const av of afterMap.views) {
    const bv = beforeViewById.get(av.id)
    if (!bv) {
      hasChanges = true
      affected.add(av.id)
      touchedViewIds.add(av.id)
      for (const g of av.groups) {
        affected.add(g.id)
        touchedGroupKeys.add(`${av.id}/${g.id}`)
      }
      for (const occ of av.occurrences) affected.add(occ.nodeId)
      continue
    }

    if (
      bv.title !== av.title ||
      bv.parentViewId !== av.parentViewId ||
      (bv.centerNodeId ?? undefined) !== (av.centerNodeId ?? undefined)
    ) {
      hasChanges = true
      affected.add(av.id)
      touchedViewIds.add(av.id)
    }

    const beforeGroupById = new Map(bv.groups.map(g => [g.id, g]))
    const afterGroupById = new Map(av.groups.map(g => [g.id, g]))
    if (bv.groups.length !== av.groups.length || bv.groups.some((g, idx) => av.groups[idx]?.id !== g.id)) {
      hasChanges = true
      affected.add(av.id)
      touchedViewIds.add(av.id)
    }
    for (const ag of av.groups) {
      const bg = beforeGroupById.get(ag.id)
      if (!bg || bg.title !== ag.title || bg.number !== ag.number || bg.category !== ag.category) {
        hasChanges = true
        affected.add(av.id)
        affected.add(ag.id)
        touchedViewIds.add(av.id)
        touchedGroupKeys.add(`${av.id}/${ag.id}`)
      }
    }
    for (const bg of bv.groups) {
      if (!afterGroupById.has(bg.id)) {
        hasChanges = true
        affected.add(av.id)
        affected.add(bg.id)
        touchedViewIds.add(av.id)
        removals.push(`分组 ${av.id}/${bg.id}`)
      }
    }

    const beforeOccByNode = new Map(bv.occurrences.map(o => [o.nodeId, o]))
    const afterOccByNode = new Map(av.occurrences.map(o => [o.nodeId, o]))
    if (
      bv.occurrences.length !== av.occurrences.length ||
      bv.occurrences.some((o, idx) => av.occurrences[idx]?.nodeId !== o.nodeId)
    ) {
      hasChanges = true
      affected.add(av.id)
      touchedViewIds.add(av.id)
    }
    for (const ao of av.occurrences) {
      const bo = beforeOccByNode.get(ao.nodeId)
      if (!bo || (bo.groupId ?? undefined) !== (ao.groupId ?? undefined)) {
        hasChanges = true
        affected.add(av.id)
        affected.add(ao.nodeId)
        touchedViewIds.add(av.id)
        if (ao.groupId) touchedGroupKeys.add(`${av.id}/${ao.groupId}`)
        if (bo?.groupId) touchedGroupKeys.add(`${av.id}/${bo.groupId}`)
      }
    }
    for (const bo of bv.occurrences) {
      if (!afterOccByNode.has(bo.nodeId)) {
        hasChanges = true
        affected.add(av.id)
        affected.add(bo.nodeId)
        touchedViewIds.add(av.id)
        if (bo.groupId) touchedGroupKeys.add(`${av.id}/${bo.groupId}`)
        removals.push(`出现位置 ${av.id}/${bo.nodeId}`)
      }
    }

    if (JSON.stringify(bv.relationIds) !== JSON.stringify(av.relationIds)) {
      hasChanges = true
      affected.add(av.id)
      touchedViewIds.add(av.id)
      const beforeSet = new Set(bv.relationIds)
      const afterSet = new Set(av.relationIds)
      for (const rid of av.relationIds) {
        if (!beforeSet.has(rid)) touchedRelationIds.add(rid)
      }
      for (const rid of bv.relationIds) {
        if (!afterSet.has(rid) && afterRelById.has(rid)) {
          removals.push(`视图关系引用 ${av.id}/${rid}`)
        }
      }
    }
  }

  for (const bv of beforeMap.views) {
    if (afterViewById.has(bv.id)) continue
    hasChanges = true
    affected.add(bv.id)
    removals.push(`视图 ${bv.id}`)
    for (const bg of bv.groups) {
      affected.add(bg.id)
      removals.push(`分组 ${bv.id}/${bg.id}`)
    }
    for (const bo of bv.occurrences) {
      affected.add(bo.nodeId)
      removals.push(`出现位置 ${bv.id}/${bo.nodeId}`)
    }
    for (const rid of bv.relationIds) {
      removals.push(`视图关系引用 ${bv.id}/${rid}`)
    }
    // 修复旧 warnings.ts 19-op switch 漏判 delete_view 的问题：同步标记存活父视图与存活中心节点
    if (bv.parentViewId && afterViewById.has(bv.parentViewId)) {
      touchedViewIds.add(bv.parentViewId)
    }
    if (bv.centerNodeId && afterNodeById.has(bv.centerNodeId)) {
      touchedNodeIds.add(bv.centerNodeId)
    }
  }

  // 3. 关系增改删
  const markViewsForRel = (map: KnowledgeMap, relId: string) => {
    for (const v of map.views) {
      if (v.relationIds.includes(relId) && afterViewById.has(v.id)) {
        touchedViewIds.add(v.id)
      }
    }
  }
  for (const ar of afterMap.relations) {
    const br = beforeRelById.get(ar.id)
    if (
      !br ||
      br.fromNodeId !== ar.fromNodeId ||
      br.toNodeId !== ar.toNodeId ||
      br.type !== ar.type ||
      (br.label ?? '') !== (ar.label ?? '')
    ) {
      hasChanges = true
      affected.add(ar.id)
      touchedRelationIds.add(ar.id)
      markViewsForRel(afterMap, ar.id)
    }
  }
  for (const br of beforeMap.relations) {
    if (afterRelById.has(br.id)) continue
    hasChanges = true
    affected.add(br.id)
    removals.push(`关系 ${br.id}`)
    markViewsForRel(beforeMap, br.id)
  }

  for (const nodeId of options.migratedNoteIds) {
    affected.add(nodeId)
  }

  if (options.mode === 'insert_note' && options.insertNodeId) {
    touchedNodeIds.add(options.insertNodeId)
    touchedNoteNodeIds.add(options.insertNodeId)
  } else if (options.mode === 'notes_only') {
    for (const nodeId of options.userTouchedNoteIds) {
      touchedNodeIds.add(nodeId)
    }
  }

  const previousNotesEmpty = Object.values(beforeNotes).every(value => !value || !value.trim())
  const inspectionContext: WarningInspectionContext = {
    mode: options.mode,
    hasNotesDir: options.mode === 'insert_note' ? false : options.hasNotesDir,
    hasRemoveNotes: options.mode === 'insert_note' ? false : options.hasRemoveNotes,
    previousNotesEmpty,
    notesUpdateCount: options.mode === 'insert_note' ? 0 : options.notesUpdateCount,
    touchedNodeIds,
    touchedNoteNodeIds,
    touchedViewIds,
    touchedGroupKeys,
    touchedRelationIds,
  }

  return {
    hasChanges,
    affectedIds: [...affected],
    removals: [...new Set(removals)],
    inspectionContext,
  }
}

/**
 * 编译 `atlas_create` 候选提案：
 * 单趟多错解析 DSL + 统一未绑定子图校验 + 笔记目标校验 + 视觉块校验（`dsh-plot`/`dsh-svg`）+ 落盘文件清单 + 非阻塞质量告警。
 */
export async function compileCreateProposal(input: CreateProposalInput): Promise<CompiledCreateProposal> {
  const notes = input.notes ?? {}
  const parsed = parseAtlasDsl(input.dslText, { requireBoundSubgraphs: true })
  const candidateMap: KnowledgeMap = {
    schemaVersion: 1,
    id: input.mapId,
    title: parsed.content.title,
    rootViewId: parsed.content.rootViewId,
    nodes: parsed.content.nodes.map(n => ({
      ...n,
      ...(Object.hasOwn(notes, n.id) && notes[n.id] ? { notePath: `notes/${n.id}.md` } : {}),
    })),
    views: parsed.content.views,
    relations: parsed.content.relations,
  }

  assertNoteTargetNodes(Object.keys(notes), candidateMap)

  const checked = validateMap(candidateMap, input.mapId)
  if (!checked.ok) {
    throw new AtlasError('invalid_data', '创建结构无效', checked.diagnostics)
  }

  const removals = validateCandidateVisuals({}, notes, checked.value)

  const files = new Map<string, string | null>()
  files.set('map.json', formatJson(checked.value))
  for (const node of checked.value.nodes) {
    if (node.notePath) files.set(node.notePath, notes[node.id] ?? '')
  }

  const allNodes = new Set(checked.value.nodes.map(n => n.id))
  const warningReport = collectWarningsWithContext(checked.value, notes, {
    mode: 'create',
    hasNotesDir: input.hasNotesDir,
    hasRemoveNotes: false,
    previousNotesEmpty: true,
    notesUpdateCount: Object.keys(notes).length,
    touchedNodeIds: allNodes,
    touchedNoteNodeIds: input.hasNotesDir ? new Set(allNodes) : new Set(),
    touchedViewIds: new Set(checked.value.views.map(v => v.id)),
    touchedGroupKeys: new Set(checked.value.views.flatMap(v => v.groups.map(g => `${v.id}/${g.id}`))),
    touchedRelationIds: new Set(checked.value.relations.map(r => r.id)),
  })

  const writtenNotesCount = checked.value.nodes.filter(n => Boolean(n.notePath)).length
  return {
    map: checked.value,
    notes,
    files,
    affectedIds: checked.value.nodes.map(n => n.id),
    removals,
    writtenNotesCount,
    removedNotesCount: 0,
    warningReport,
  }
}

function createViewLayoutSignature(map: KnowledgeMap) {
  const nodes = new Map(map.nodes.map(node => [node.id, node]))
  const relations = new Map(map.relations.map(rel => [rel.id, rel]))
  return (view: View) => JSON.stringify({
    groups: view.groups.map(group => group.id),
    occurrences: view.occurrences.map(({ nodeId, groupId }) => {
      const node = nodes.get(nodeId)!
      return [nodeId, groupId, node.title, node.summary]
    }),
    relations: view.relationIds.map(id => {
      const rel = relations.get(id)!
      return [id, rel.fromNodeId, rel.toNodeId, rel.type]
    }),
  })
}

/** 变化视图只保留手动固定点，自动坐标与组框交由客户端按实测高度重建。 */
function invalidateViewLayouts(baseLayout: MapLayout, before: KnowledgeMap, after: KnowledgeMap): MapLayout {
  const beforeViews = new Map(before.views.map(view => [view.id, view]))
  const afterViews = new Map(after.views.map(view => [view.id, view]))
  const beforeSignature = createViewLayoutSignature(before)
  const afterSignature = createViewLayoutSignature(after)
  const views: MapLayout['views'] = []
  for (const layout of baseLayout.views) {
    const view = afterViews.get(layout.viewId)
    if (!view) continue
    const previous = beforeViews.get(view.id)
    const changed = !previous || beforeSignature(previous) !== afterSignature(view)
    const present = new Set(view.occurrences.map(occ => occ.nodeId))
    const nodes = layout.nodes.filter(node => present.has(node.nodeId) && (!changed || node.manual))
    if (!changed) {
      views.push(nodes.length === layout.nodes.length ? layout : { ...layout, nodes })
    } else if (nodes.length) {
      views.push({
        ...layout,
        ...(baseLayout.schemaVersion === 2 ? { mode: 'vertical' } : {}),
        nodes,
        groups: [],
      })
    }
  }
  return { ...baseLayout, views }
}

/**
 * 编译 `atlas_preview` / `atlas_apply` 候选提案：
 * 支持整图 DSL、视图级局部 DSL（`viewIds` 或局部指令头）、`notesDir`、`removeNoteIds`、`insertNote`、
 * 默认静默旧格式迁移，并直接基于 `(beforeSnapshot, afterTarget)` 推导受影响范围、删除影响与增量告警。
 */
export async function compileApplyProposal(input: ApplyProposalInput): Promise<CompiledApplyProposal> {
  const { snapshot, dslText, notesUpdates, hasNotesDir, insertNote } = input
  const removeNoteIds = [...new Set(input.removeNoteIds ?? [])]
  const hasRemoveNotes = removeNoteIds.length > 0
  const explicitViewIds = input.viewIds && input.viewIds.length > 0 ? [...new Set(input.viewIds)] : undefined

  if (explicitViewIds && dslText === undefined) {
    throw new AtlasError('invalid_data', 'viewIds 仅可与 dsl 或 dslFile 配合使用')
  }

  let nextMap: KnowledgeMap
  let nextNotes: Record<string, string>
  let userTouchedNoteIds = new Set<string>()
  let writtenNotesCount = 0
  let removedNotesCount = 0
  let newAnchoredPath: string | undefined
  let mode: Exclude<InspectionMode, 'create'>

  if (insertNote) {
    mode = 'insert_note'
    const existingNode = snapshot.map.nodes.find(item => item.id === insertNote.nodeId)
    if (!existingNode || insertNote.anchor.mapId !== snapshot.map.id || insertNote.anchor.nodeId !== existingNode.id) {
      throw new AtlasError('invalid_data', '正文位置引用与目标地图或节点不一致')
    }
    let markdown: string
    try {
      markdown = await insertAnchoredNote(
        snapshot.notes[existingNode.id] ?? '',
        insertNote.anchor,
        insertNote.kind,
        insertNote.markdown,
      )
    } catch (error) {
      throw new AtlasError('invalid_data', (error as Error).message)
    }
    nextMap = structuredClone(snapshot.map)
    nextNotes = { ...snapshot.notes, [existingNode.id]: markdown }
    const targetNode = nextMap.nodes.find(item => item.id === existingNode.id)!
    if (!existingNode.notePath) {
      targetNode.notePath = `notes/${existingNode.id}.md`
      newAnchoredPath = targetNode.notePath
    }
    userTouchedNoteIds.add(existingNode.id)
    writtenNotesCount = 1
  } else if (dslText !== undefined) {
    mode = 'structural'
    const directiveViewIds = !explicitViewIds ? extractPartialDirectiveViewIds(dslText) : undefined
    const scopeViewIds = explicitViewIds ?? (directiveViewIds && directiveViewIds.length > 0 ? [...new Set(directiveViewIds)] : undefined)
    const existingViewIds = new Set(snapshot.map.views.map(v => v.id))
    const parsed = parseAtlasDsl(dslText, {
      requireBoundSubgraphs: true,
      allowUnboundViewIds: existingViewIds,
      ...(scopeViewIds
        ? {
            partial: {
              rootViewId: snapshot.map.rootViewId,
              knownNodeIds: new Set(snapshot.map.nodes.map(n => n.id)),
              knownViewIds: existingViewIds,
            },
          }
        : {}),
    })

    const merged = scopeViewIds
      ? mergePartialDslIntoMap(snapshot.map, snapshot.notes, parsed, scopeViewIds)
      : mergeFullDslIntoMap(snapshot.map, snapshot.notes, parsed)

    nextMap = merged.map
    nextNotes = merged.notes

    const noteResult = applyNoteMutations(nextMap, nextNotes, notesUpdates, removeNoteIds)
    userTouchedNoteIds = noteResult.userTouchedNoteIds
    writtenNotesCount = noteResult.writtenNotesCount
    removedNotesCount = noteResult.removedNotesCount
  } else {
    mode = 'notes_only'
    nextMap = structuredClone(snapshot.map)
    nextNotes = { ...snapshot.notes }
    const noteResult = applyNoteMutations(nextMap, nextNotes, notesUpdates, removeNoteIds)
    userTouchedNoteIds = noteResult.userTouchedNoteIds
    writtenNotesCount = noteResult.writtenNotesCount
    removedNotesCount = noteResult.removedNotesCount
  }

  const checked = validateMap(nextMap, snapshot.map.id)
  if (!checked.ok) {
    throw new AtlasError('invalid_data', '候选结构无效', checked.diagnostics)
  }
  nextMap = checked.value

  // 默认静默规划旧格式升级（v1/columns 布局、旧 dsh-plot、旧图片引用），损坏旧图块原样保留。
  const legacyPlan = planLegacyMapMigration(snapshot, isValidNormalizedPlot)
  const migratedNoteIds = new Set<string>()
  for (const [nodeId, migratedMarkdown] of Object.entries(legacyPlan.notes)) {
    if (!nextMap.nodes.some(n => n.id === nodeId)) continue
    if ((nextNotes[nodeId] ?? '') === (snapshot.notes[nodeId] ?? '') && !removeNoteIds.includes(nodeId)) {
      nextNotes[nodeId] = migratedMarkdown
      migratedNoteIds.add(nodeId)
    }
  }

  const diff = diffSnapshots(snapshot.map, snapshot.notes, nextMap, nextNotes, {
    mode,
    hasNotesDir,
    hasRemoveNotes,
    notesUpdateCount: notesUpdates ? Object.keys(notesUpdates).length : 0,
    userTouchedNoteIds,
    migratedNoteIds,
    ...(insertNote ? { insertNodeId: insertNote.nodeId } : {}),
  })

  if (!diff.hasChanges && !legacyPlan.needsMigration) {
    return {
      noChange: true,
      map: nextMap,
      notes: nextNotes,
      files: new Map(),
      affectedIds: [],
      removals: [],
      writtenNotesCount: 0,
      removedNotesCount: 0,
      previewRequestHash: await hashJson({ noChange: true }),
      warningReport: { warnings: [] },
    }
  }

  const visualRemovals = validateCandidateVisuals(snapshot.notes, nextNotes, nextMap)
  const removals = [...new Set([...diff.removals, ...visualRemovals])]

  const files = new Map<string, string | null>()
  if (JSON.stringify(snapshot.map) !== JSON.stringify(nextMap)) {
    files.set('map.json', formatJson(nextMap))
  }
  for (const node of nextMap.nodes) {
    if (node.notePath) files.set(node.notePath, nextNotes[node.id] ?? '')
  }
  for (const node of snapshot.map.nodes) {
    if (
      node.notePath &&
      !nextMap.nodes.some(
        next => next.notePath && normalizeNotePathKey(next.notePath) === normalizeNotePathKey(node.notePath!),
      )
    ) {
      files.set(node.notePath, null)
    }
  }

  const baseLayout = legacyPlan.layout ?? snapshot.layout
  if (baseLayout) {
    const nextLayout = invalidateViewLayouts(baseLayout, snapshot.map, nextMap)
    if (legacyPlan.layout || JSON.stringify(nextLayout) !== JSON.stringify(snapshot.layout)) {
      files.set('layout.json', formatJson(nextLayout))
    }
  }

  // 规范化目标文件集合哈希：确保 dsl -> preview_required(draftFile/previewToken) -> dslFile 确认 100% 匹配
  const canonicalFiles = [...files.entries()].sort(([a], [b]) => a.localeCompare(b))
  const previewRequestHash = await hashJson({
    mapId: snapshot.map.id,
    files: canonicalFiles,
    removals,
  })

  const warningReport = collectWarningsWithContext(nextMap, nextNotes, diff.inspectionContext)

  return {
    noChange: false,
    map: nextMap,
    notes: nextNotes,
    files,
    affectedIds: diff.affectedIds,
    removals,
    writtenNotesCount,
    removedNotesCount,
    previewRequestHash,
    ...(newAnchoredPath ? { newAnchoredPath } : {}),
    warningReport,
  }
}
