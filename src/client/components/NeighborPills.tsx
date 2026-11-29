import { useEffect, useState, type CSSProperties } from 'react'
import type { KnowledgeMap, View } from '../../shared/map-types.ts'
import { InlineRichText } from './InlineRichText.tsx'

export interface NeighborItem {
  nodeId: string
  title: string
  relationId: string
  label?: string
}
export interface ViewNeighbors {
  prerequisites: NeighborItem[]
  dependents: NeighborItem[]
  supplements: NeighborItem[]
}
export function computeViewNeighbors(map: KnowledgeMap, view: View, nodeId: string): ViewNeighbors {
  const result: ViewNeighbors = { prerequisites: [], dependents: [], supplements: [] }
  const visible = new Set(view.occurrences.map(o => o.nodeId))
  if (view.centerNodeId) visible.add(view.centerNodeId)
  const relations = new Map(map.relations.map(r => [r.id, r]))
  const nodes = new Map(map.nodes.map(n => [n.id, n]))
  for (const id of view.relationIds) {
    const r = relations.get(id)
    if (!r || !visible.has(r.fromNodeId) || !visible.has(r.toNodeId)) continue
    if (r.fromNodeId !== nodeId && r.toNodeId !== nodeId) continue
    const target = r.fromNodeId === nodeId ? r.toNodeId : r.fromNodeId
    const node = nodes.get(target)
    if (!node || target === nodeId) continue
    const role = r.type === 'supplement' ? 'supplements' : r.toNodeId === nodeId ? 'prerequisites' : 'dependents'
    if (!result[role].some(item => item.nodeId === target))
      result[role].push({ nodeId: target, title: node.title, relationId: id, label: r.label })
  }
  return result
}
export function NeighborPills({ map, view, nodeId, onSelect }: {
  map: KnowledgeMap; view: View; nodeId: string; onSelect: (nodeId: string) => void
}) {
  const [pinned, setPinned] = useState(false)
  useEffect(() => {
    setPinned(false)
  }, [nodeId, view.id])

  const neighbors = computeViewNeighbors(map, view, nodeId)
  const roles = ['prerequisites', 'dependents', 'supplements'] as const
  const titles = { prerequisites: '前置依赖', dependents: '后续节点', supplements: '补充关联' }
  const activeRoles = roles.filter(role => neighbors[role].length > 0)
  if (!activeRoles.length) return null

  const totalCount = activeRoles.reduce((sum, role) => sum + neighbors[role].length, 0)
  const stackable = totalCount > 1
  const summaryTitle = activeRoles.map(role => `${titles[role]} ${neighbors[role].length}`).join(' · ')

  return (
    <section
      className={`neighbor-pills${stackable ? ' is-stackable' : ''}${activeRoles.length > 1 ? ' has-multi-groups' : ''}${pinned ? ' is-expanded' : ''}`}
      aria-label="当前视图关联节点"
    >
      <div className="neighbor-pills-surface">
        {stackable && (
          <button
            type="button"
            className="neighbor-pills-toggle"
            aria-expanded={pinned}
            aria-label={pinned ? '取消固定并收起关联节点' : `固定展开全部 ${totalCount} 个关联节点`}
            title={pinned ? `${summaryTitle}（点击取消固定）` : `${summaryTitle}（悬停展开，点击固定）`}
            onClick={() => setPinned(prev => !prev)}
          >
            <span className="neighbor-pills-count">{totalCount}</span>
            <svg
              className="neighbor-pills-chevron"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M3 4.5 6 7.5 9 4.5" />
            </svg>
          </button>
        )}
        {activeRoles.map((role, groupIndex) => (
          <div
            className={`neighbor-pill-group${groupIndex === 0 ? ' is-primary-group' : ' is-extra-group'}`}
            data-role={role}
            key={role}
          >
            <h4>{titles[role]}</h4>
            <div className="neighbor-pill-list">
              {neighbors[role].map((item, idx) => (
                <button
                  key={item.nodeId}
                  type="button"
                  className="neighbor-pill"
                  style={{ '--pill-z': neighbors[role].length - idx } as CSSProperties}
                  data-neighbor-node={item.nodeId}
                  data-neighbor-role={role}
                  title={item.label}
                  onClick={() => onSelect(item.nodeId)}
                >
                  <InlineRichText text={item.title} />
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
