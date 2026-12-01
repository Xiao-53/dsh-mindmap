import type { KnowledgeMap } from '../../shared/map-types.ts'
import {
  collectWarningsWithContext,
  type WarningInspectionContext,
  type WarningReport,
} from '../../shared/map-quality.ts'

export interface BuildApplyContextOptions {
  mode: 'structural' | 'notes_only' | 'insert_note'
  beforeMap: KnowledgeMap
  beforeNotes: Record<string, string>
  afterMap: KnowledgeMap
  computedChanges: ReadonlyArray<Record<string, unknown>>
  hasNotesDir: boolean
  hasRemoveNotes: boolean
  notesUpdateCount: number
  insertNodeId?: string
}

/** 为 `atlas_create` 构造全量检测上下文（无 `notesDir` 时豁免带子图父节点缺正文）。 */
export function buildCreateInspectionContext(
  map: KnowledgeMap,
  hasNotesDir: boolean,
  notesUpdateCount = 0,
): WarningInspectionContext {
  const allNodes = new Set(map.nodes.map(n => n.id))
  return {
    mode: 'create',
    hasNotesDir,
    hasRemoveNotes: false,
    previousNotesEmpty: true,
    notesUpdateCount,
    touchedNodeIds: allNodes,
    touchedNoteNodeIds: hasNotesDir ? new Set(allNodes) : new Set(),
    touchedViewIds: new Set(map.views.map(v => v.id)),
    touchedGroupKeys: new Set(map.views.flatMap(v => v.groups.map(g => `${v.id}/${g.id}`))),
    touchedRelationIds: new Set(map.relations.map(r => r.id)),
  }
}

/** 根据 `AtlasToolEngine` 的操作模式与原子变更集合推导增量检测作用域。 */
export function buildInspectionContext(options: BuildApplyContextOptions): WarningInspectionContext {
  const {
    mode,
    beforeMap,
    beforeNotes,
    afterMap,
    computedChanges,
    hasNotesDir,
    hasRemoveNotes,
    notesUpdateCount,
    insertNodeId,
  } = options

  const previousNotesEmpty = Object.values(beforeNotes).every(value => !value || !value.trim())
  const touchedNodeIds = new Set<string>()
  const touchedNoteNodeIds = new Set<string>()
  const touchedViewIds = new Set<string>()
  const touchedGroupKeys = new Set<string>()
  const touchedRelationIds = new Set<string>()

  if (mode === 'insert_note') {
    if (insertNodeId) {
      touchedNodeIds.add(insertNodeId)
      touchedNoteNodeIds.add(insertNodeId)
    }
    return {
      mode,
      hasNotesDir: false,
      hasRemoveNotes: false,
      previousNotesEmpty,
      notesUpdateCount: 0,
      touchedNodeIds,
      touchedNoteNodeIds,
      touchedViewIds,
      touchedGroupKeys,
      touchedRelationIds,
    }
  }

  if (mode === 'notes_only') {
    for (const change of computedChanges) {
      if ((change.op === 'set_note' || change.op === 'remove_note') && typeof change.nodeId === 'string') {
        touchedNodeIds.add(change.nodeId)
        touchedNoteNodeIds.add(change.nodeId)
      }
    }
    return {
      mode,
      hasNotesDir,
      hasRemoveNotes,
      previousNotesEmpty,
      notesUpdateCount,
      touchedNodeIds,
      touchedNoteNodeIds,
      touchedViewIds,
      touchedGroupKeys,
      touchedRelationIds,
    }
  }

  const beforeViewById = new Map(beforeMap.views.map(v => [v.id, v]))
  const recordViewsForRelation = (map: KnowledgeMap, relationId: string) => {
    for (const view of map.views) {
      if (view.relationIds.includes(relationId)) touchedViewIds.add(view.id)
    }
  }

  for (const change of computedChanges) {
    const op = change.op
    switch (op) {
      case 'add_node': {
        const node = change.node as { id?: unknown } | undefined
        if (typeof node?.id === 'string') touchedNodeIds.add(node.id)
        break
      }
      case 'update_node': {
        if (typeof change.nodeId === 'string') touchedNodeIds.add(change.nodeId)
        break
      }
      case 'set_child_view': {
        if (typeof change.nodeId === 'string' && typeof change.viewId === 'string') {
          touchedNodeIds.add(change.nodeId)
          touchedViewIds.add(change.viewId)
        }
        break
      }
      case 'add_view': {
        const view = change.view as { id?: unknown; groups?: Array<{ id?: unknown }> } | undefined
        if (typeof view?.id === 'string') {
          touchedViewIds.add(view.id)
          for (const g of view.groups ?? []) {
            if (typeof g?.id === 'string') touchedGroupKeys.add(`${view.id}/${g.id}`)
          }
        }
        break
      }
      case 'update_view': {
        if (typeof change.viewId === 'string') touchedViewIds.add(change.viewId)
        break
      }
      case 'add_group': {
        const group = change.group as { id?: unknown } | undefined
        if (typeof change.viewId === 'string') {
          touchedViewIds.add(change.viewId)
          if (typeof group?.id === 'string') touchedGroupKeys.add(`${change.viewId}/${group.id}`)
        }
        break
      }
      case 'update_group': {
        if (typeof change.viewId === 'string' && typeof change.groupId === 'string') {
          touchedViewIds.add(change.viewId)
          touchedGroupKeys.add(`${change.viewId}/${change.groupId}`)
        }
        break
      }
      case 'remove_group': {
        if (typeof change.viewId === 'string') touchedViewIds.add(change.viewId)
        break
      }
      case 'put_occurrence':
      case 'remove_occurrence': {
        if (typeof change.viewId === 'string' && typeof change.nodeId === 'string') {
          touchedViewIds.add(change.viewId)
          if (op === 'put_occurrence' && typeof change.groupId === 'string') {
            touchedGroupKeys.add(`${change.viewId}/${change.groupId}`)
          }
          const prevOcc = beforeViewById
            .get(change.viewId)
            ?.occurrences.find(o => o.nodeId === change.nodeId)
          if (prevOcc?.groupId) {
            touchedGroupKeys.add(`${change.viewId}/${prevOcc.groupId}`)
          }
        }
        break
      }
      case 'add_relation': {
        const relation = change.relation as { id?: unknown } | undefined
        if (typeof relation?.id === 'string') {
          touchedRelationIds.add(relation.id)
          recordViewsForRelation(afterMap, relation.id)
        }
        break
      }
      case 'update_relation': {
        if (typeof change.relationId === 'string') {
          touchedRelationIds.add(change.relationId)
          recordViewsForRelation(afterMap, change.relationId)
        }
        break
      }
      case 'remove_relation': {
        if (typeof change.relationId === 'string') {
          recordViewsForRelation(beforeMap, change.relationId)
        }
        break
      }
      case 'set_view_relations': {
        if (typeof change.viewId === 'string') {
          touchedViewIds.add(change.viewId)
          const beforeRelIds = new Set(beforeViewById.get(change.viewId)?.relationIds ?? [])
          if (Array.isArray(change.relationIds)) {
            for (const relId of change.relationIds) {
              if (typeof relId === 'string' && !beforeRelIds.has(relId)) {
                touchedRelationIds.add(relId)
              }
            }
          }
        }
        break
      }
      case 'delete_node': {
        if (typeof change.nodeId === 'string') {
          for (const view of beforeMap.views) {
            const occ = view.occurrences.find(o => o.nodeId === change.nodeId)
            if (occ) {
              touchedViewIds.add(view.id)
              if (occ.groupId) touchedGroupKeys.add(`${view.id}/${occ.groupId}`)
            }
          }
        }
        break
      }
      case 'set_note':
      case 'remove_note': {
        if (typeof change.nodeId === 'string') touchedNoteNodeIds.add(change.nodeId)
        break
      }
    }
  }

  return {
    mode,
    hasNotesDir,
    hasRemoveNotes,
    previousNotesEmpty,
    notesUpdateCount,
    touchedNodeIds,
    touchedNoteNodeIds,
    touchedViewIds,
    touchedGroupKeys,
    touchedRelationIds,
  }
}

/** 收集工具层非阻塞软告警（按增量作用域过滤、排序与上限截断）。 */
export function collectToolWarnings(
  map: KnowledgeMap,
  notes: Record<string, string>,
  context: WarningInspectionContext,
): WarningReport {
  return collectWarningsWithContext(map, notes, context)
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
