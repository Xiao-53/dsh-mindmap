import type {
  Category,
  Diagnostic,
  Group,
  Icon,
  KnowledgeMap,
  KnowledgeNode,
  Occurrence,
  Relation,
  View,
} from './map-types.ts'

type RelationType = Relation['type']
type IconName = Icon
type Node = KnowledgeNode

export class DslError extends Error {
  code: string
  diagnostics: Diagnostic[]
  constructor(code: string, message: string, diagnostics: Diagnostic[] = []) {
    super(message)
    this.name = 'DslError'
    this.code = code
    this.diagnostics = diagnostics
  }
}

const ID_RE = /^[A-Za-z0-9_-]+$/
const CATEGORIES = new Set<Category>(['blue', 'sage', 'plum', 'gold', 'terra'])
const ICONS = new Set<IconName>([
  'book',
  'atom',
  'layers',
  'branch',
  'target',
  'spark',
  'flask',
  'check',
  'alert',
  'formula',
  'link',
  'grid',
  'idea',
  'arrows',
])

export interface DslMapContent {
  title: string
  rootViewId: string
  nodes: Array<{
    id: string
    title: string
    summary: string
    category: Category
    icon: IconName
    childViewId?: string
  }>
  views: View[]
  relations: Relation[]
}

export interface ParsedAtlasDsl {
  operationId?: string
  content: DslMapContent
  viewLineNumbers?: Record<string, number>
}

export interface ParseAtlasDslOptions {
  /** 严格要求所有非根子图必须通过父节点 `-> sub:<id>` 或子图头 `(of <nodeId>)` 绑定入口节点（防止生成无法下钻的孤儿视图）。 */
  requireBoundSubgraphs?: boolean
}

export function assertNoteTargetNodes(
  noteIds: readonly string[],
  map: Pick<DslMapContent, 'nodes' | 'views'>,
): void {
  const nodeIdSet = new Set(map.nodes.map(n => n.id))
  const missing = noteIds.filter(id => !nodeIdSet.has(id))
  if (missing.length === 0) return

  const viewIds = new Set(map.views.map(v => v.id))
  const groupIds = new Set(map.views.flatMap(v => v.groups.map(g => g.id)))
  const diagnostics: Diagnostic[] = []
  const reasons: string[] = []
  for (const id of missing) {
    const role = viewIds.has(id)
      ? '视图 ID（仅节点支持 <nodeId>.md，视图无独立正文）'
      : groupIds.has(id)
        ? '分组 ID（仅节点支持 <nodeId>.md，分组无独立正文）'
        : '不存在的节点 ID'
    const message = `notes/${id}.md 目标无效：${id} 是${role}`
    diagnostics.push({ path: `notes/${id}.md`, code: 'invalid_note_target', message })
    reasons.push(`${id}（${role}）`)
  }
  const validIds = map.nodes.map(n => n.id)
  const sample =
    validIds.length <= 40
      ? validIds.join(', ')
      : `${validIds.slice(0, 40).join(', ')} ...（共 ${validIds.length} 个）`
  throw new DslError(
    'invalid_data',
    `notesDir 中有 ${missing.length} 个文件名不是有效节点 ID：${reasons.join('；')}。有效节点 ID：${sample}`,
    diagnostics,
  )
}

interface ParsedViewDraft {
  id: string
  title: string
  explicitParentViewId?: string | null
  explicitCenterNodeId?: string
  groups: Group[]
  occurrences: Occurrence[]
  edgeLines: Array<{
    lineNo: number
    explicitId?: string
    fromNodeId: string
    toNodeId: string
    type: RelationType
    label?: string
  }>
  lineNo: number
}

function dslError(lineNo: number, message: string): DslError {
  return new DslError('invalid_data', `DSL 第 ${lineNo} 行：${message}`, [
    { path: `dsl:${lineNo}`, code: 'invalid_dsl', message },
  ])
}

function findUnescapedPipe(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') {
      i++
      continue
    }
    if (text[i] === '|') return i
  }
  return -1
}

function escapePipe(text: string): string {
  return text.replaceAll('|', '\\|')
}

function unescapePipe(text: string): string {
  return text.replaceAll('\\|', '|')
}

function parseMetaBracket(raw: string, lineNo: number): { category?: Category; icon?: IconName } {
  const tokens = raw
    .split(/[\s,，]+/)
    .map(t => t.trim())
    .filter(Boolean)
  let category: Category | undefined
  let icon: IconName | undefined
  for (const token of tokens) {
    if (CATEGORIES.has(token as Category)) {
      if (category) throw dslError(lineNo, `重复指定 category：${token}`)
      category = token as Category
    } else if (ICONS.has(token as IconName)) {
      if (icon) throw dslError(lineNo, `重复指定 icon：${token}`)
      icon = token as IconName
    } else {
      throw dslError(
        lineNo,
        `未知的节点标签 "${token}"；仅允许 category（blue/sage/plum/gold/terra）或 icon（book/atom/layers/branch/target/spark/flask/check/alert/formula/link/grid/idea/arrows）`,
      )
    }
  }
  return { category, icon }
}

function parseViewHeader(rest: string, lineNo: number): {
  id: string
  title: string
  explicitParentViewId?: string | null
  explicitCenterNodeId?: string
} {
  let working = rest.trim()
  let explicitParentViewId: string | null | undefined
  let explicitCenterNodeId: string | undefined

  const parenMatch = /\s*\(([^()]+)\)\s*$/.exec(working)
  if (parenMatch) {
    const inner = parenMatch[1].trim()
    let recognized = false
    const ofMatch = /^of\s+([A-Za-z0-9_-]+)$/i.exec(inner)
    if (ofMatch) {
      explicitCenterNodeId = ofMatch[1]
      recognized = true
    } else if (/^(?:parent|center)\s*:/i.test(inner)) {
      recognized = true
      for (const part of inner.split(/[,，]/)) {
        const kv = /^(parent|center)\s*:\s*([A-Za-z0-9_-]+)$/i.exec(part.trim())
        if (!kv) throw dslError(lineNo, `视图元信息语法无效：(${inner})`)
        const key = kv[1].toLowerCase()
        const val = kv[2]
        if (key === 'parent') {
          explicitParentViewId = val.toLowerCase() === 'null' ? null : val
        } else {
          explicitCenterNodeId = val
        }
      }
    }
    if (recognized) {
      working = working.slice(0, parenMatch.index).trim()
    }
  }

  const pipeIdx = working.indexOf('|')
  let id: string
  let title: string
  if (pipeIdx >= 0) {
    id = working.slice(0, pipeIdx).trim()
    title = working.slice(pipeIdx + 1).trim()
  } else {
    const spaceIdx = working.search(/\s+/)
    if (spaceIdx < 0) {
      id = working
      title = working
    } else {
      id = working.slice(0, spaceIdx).trim()
      title = working.slice(spaceIdx).trim()
    }
  }
  if (!ID_RE.test(id)) throw dslError(lineNo, `视图 ID 非法：${id}`)
  if (!title) throw dslError(lineNo, `视图 ${id} 缺少标题`)
  return { id, title, explicitParentViewId, explicitCenterNodeId }
}

function parseGroupHeader(rest: string, lineNo: number, nextAutoNumber: number): Group {
  let working = rest.trim()
  let category: Category = 'blue'
  const catMatch = /\s*\[([^\[\]]+)\]\s*$/.exec(working)
  if (catMatch) {
    const rawCat = catMatch[1].trim()
    if (!CATEGORIES.has(rawCat as Category)) {
      throw dslError(lineNo, `分组颜色非法：${rawCat}（应为 blue/sage/plum/gold/terra）`)
    }
    category = rawCat as Category
    working = working.slice(0, catMatch.index).trim()
  }

  const parts = working.split('|').map(p => p.trim())
  const id = parts[0]
  if (!ID_RE.test(id)) throw dslError(lineNo, `分组 ID 非法：${id}`)

  let number: string
  let title: string
  if (parts.length >= 3) {
    number = parts[1] || String(nextAutoNumber)
    title = parts.slice(2).join(' | ').trim()
  } else if (parts.length === 2) {
    const rawTitle = parts[1]
    const numMatch = /^([0-9A-Za-z]+)(?:\.|、)\s*(.+)$/.exec(rawTitle)
    if (numMatch) {
      number = numMatch[1]
      title = numMatch[2].trim()
    } else {
      number = String(nextAutoNumber)
      title = rawTitle
    }
  } else {
    throw dslError(lineNo, `分组 ${id} 缺少标题（格式：### group <id> | <标题> [category]）`)
  }
  if (!title) throw dslError(lineNo, `分组 ${id} 标题不能为空`)
  return { id, title, number, category }
}

export function parseAtlasDsl(source: string, options?: ParseAtlasDslOptions): ParsedAtlasDsl {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')

  let mapTitle = ''
  let operationId: string | undefined
  const views: ParsedViewDraft[] = []
  const nodeMap = new Map<string, DslMapContent['nodes'][number] & { firstViewId: string }>()
  const subviewLinksFromNodes = new Map<string, { nodeId: string; viewId: string; lineNo: number }>()

  let currentView: ParsedViewDraft | undefined
  let currentGroup: Group | undefined
  let inEdges = false
  let lastDefinedNode: (DslMapContent['nodes'][number] & { firstViewId: string }) | undefined
  let lastDefinedNodeHasSummary = false

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1
    const rawLine = lines[i]
    const trimmed = rawLine.trim()
    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) continue

    // 紧跟在节点定义后的缩进引用行 `  > summary`（支持无损多行摘要与空续行 `  >`）
    const quoteMatch = /^\s*> ?(.*)$/.exec(rawLine)
    if (quoteMatch) {
      if (!lastDefinedNode) throw dslError(lineNo, '摘要行 `>` 必须紧跟在节点定义行之后')
      const cont = quoteMatch[1]
      if (!lastDefinedNodeHasSummary) {
        lastDefinedNode.summary = cont
        lastDefinedNodeHasSummary = true
      } else {
        lastDefinedNode.summary = `${lastDefinedNode.summary}\n${cont}`
      }
      continue
    }

    lastDefinedNode = undefined
    lastDefinedNodeHasSummary = false

    // 顶层标题 `# 地图标题`
    if (/^#\s+/.test(trimmed) && !/^##/.test(trimmed)) {
      if (mapTitle) throw dslError(lineNo, '地图标题 `# ...` 只能出现一次')
      mapTitle = trimmed.replace(/^#\s+/, '').trim()
      continue
    }

    // 首部可选元信息（第一个视图之前）
    if (!currentView) {
      const opMatch = /^operationId\s*:\s*([A-Za-z0-9_-]+)$/i.exec(trimmed)
      if (opMatch) {
        operationId = opMatch[1]
        continue
      }
    }

    // 视图声明 `## view <id> | <title> ...`
    const viewMatch = /^##\s+view\s+(.+)$/i.exec(trimmed)
    if (viewMatch) {
      const parsed = parseViewHeader(viewMatch[1], lineNo)
      if (views.some(v => v.id === parsed.id)) {
        throw dslError(lineNo, `视图 ID 重复：${parsed.id}`)
      }
      currentView = {
        id: parsed.id,
        title: parsed.title,
        explicitParentViewId: parsed.explicitParentViewId,
        explicitCenterNodeId: parsed.explicitCenterNodeId,
        groups: [],
        occurrences: [],
        edgeLines: [],
        lineNo,
      }
      views.push(currentView)
      currentGroup = undefined
      inEdges = false
      continue
    }

    if (!currentView) {
      throw dslError(lineNo, `在声明任何 \`## view\` 之前出现无法识别的内容：${trimmed}`)
    }

    // 分组声明 `### group <id> | ...`
    const groupMatch = /^###\s+group\s+(.+)$/i.exec(trimmed)
    if (groupMatch) {
      const group = parseGroupHeader(groupMatch[1], lineNo, currentView.groups.length + 1)
      if (currentView.groups.some(g => g.id === group.id)) {
        throw dslError(lineNo, `视图 ${currentView.id} 内分组 ID 重复：${group.id}`)
      }
      currentView.groups.push(group)
      currentGroup = group
      inEdges = false
      continue
    }

    // 退出分组 `### ungrouped`
    if (/^###\s+ungrouped\s*$/i.test(trimmed)) {
      currentGroup = undefined
      inEdges = false
      continue
    }

    // 连线区块 `### edges` / `### relations`
    if (/^###\s+(?:edges|relations)\s*$/i.test(trimmed)) {
      inEdges = true
      continue
    }

    // 列表项 `- ...`
    const itemMatch = /^-\s+(.+)$/.exec(trimmed)
    if (!itemMatch) {
      throw dslError(lineNo, `无法解析的行：${trimmed}`)
    }
    const itemBody = itemMatch[1].trim()

    if (inEdges) {
      let rest = itemBody
      let explicitId: string | undefined
      const idPrefix = /^\[([A-Za-z0-9_-]+)\]\s+(.+)$/.exec(rest)
      if (idPrefix) {
        explicitId = idPrefix[1]
        rest = idPrefix[2].trim()
      }
      const edgeMatch = /^([A-Za-z0-9_-]+)\s*(->|\.\.>)\s*([A-Za-z0-9_-]+)(?:\s*:\s*(.+))?$/.exec(rest)
      if (!edgeMatch) {
        throw dslError(lineNo, `连线语法无效：${itemBody}（示例：a -> b 或 a ..> b : 说明）`)
      }
      const fromNodeId = edgeMatch[1]
      const type: RelationType = edgeMatch[2] === '..>' ? 'supplement' : 'dependency'
      const toNodeId = edgeMatch[3]
      const label = edgeMatch[4]?.trim() || undefined
      currentView.edgeLines.push({ lineNo, explicitId, fromNodeId, toNodeId, type, label })
      continue
    }

    // 复用已有节点 `- @nodeId`
    const refMatch = /^@([A-Za-z0-9_-]+)$/.exec(itemBody)
    if (refMatch) {
      const nodeId = refMatch[1]
      if (currentView.occurrences.some(o => o.nodeId === nodeId)) {
        throw dslError(lineNo, `视图 ${currentView.id} 中节点 ${nodeId} 重复出现`)
      }
      currentView.occurrences.push(currentGroup ? { nodeId, groupId: currentGroup.id } : { nodeId })
      continue
    }

    // 新节点定义 `- nodeId [meta?] title [-> sub:childViewId] [| summary]`
    const pipeIdx = findUnescapedPipe(itemBody)
    const head = (pipeIdx >= 0 ? itemBody.slice(0, pipeIdx) : itemBody).trim()
    const summary = pipeIdx >= 0 ? itemBody.slice(pipeIdx + 1).replace(/^ /, '') : ''

    let workingHead = head
    let childViewId: string | undefined
    const subMatch = /\s*->\s*sub:([A-Za-z0-9_-]+)\s*$/.exec(workingHead)
    if (subMatch) {
      childViewId = subMatch[1]
      workingHead = workingHead.slice(0, subMatch.index).trim()
    }

    const idTokenMatch = /^([A-Za-z0-9_-]+)(?:\s+(.*))?$/.exec(workingHead)
    if (!idTokenMatch) {
      throw dslError(lineNo, `节点定义缺少合法 ID：${itemBody}`)
    }
    const nodeId = idTokenMatch[1]
    let titleRest = (idTokenMatch[2] ?? '').trim()
    let category: Category | undefined
    let icon: IconName | undefined

    const metaMatch = /^\[([^\[\]]+)\]\s*(.*)$/.exec(titleRest)
    if (metaMatch) {
      const meta = parseMetaBracket(metaMatch[1], lineNo)
      category = meta.category
      icon = meta.icon
      titleRest = metaMatch[2].trim()
    }

    const unescapedTitle = unescapePipe(titleRest)
    if (!unescapedTitle) {
      throw dslError(lineNo, `节点 ${nodeId} 缺少标题`)
    }
    if (nodeMap.has(nodeId)) {
      throw dslError(lineNo, `节点 ${nodeId} 重复定义；跨视图复用请使用 \`- @${nodeId}\``)
    }
    if (currentView.occurrences.some(o => o.nodeId === nodeId)) {
      throw dslError(lineNo, `视图 ${currentView.id} 中节点 ${nodeId} 重复出现`)
    }

    const nodeEntry: DslMapContent['nodes'][number] & { firstViewId: string } = {
      id: nodeId,
      title: unescapedTitle,
      summary,
      category: category ?? currentGroup?.category ?? 'blue',
      icon: icon ?? (childViewId ? 'layers' : 'book'),
      ...(childViewId ? { childViewId } : {}),
      firstViewId: currentView.id,
    }
    nodeMap.set(nodeId, nodeEntry)
    currentView.occurrences.push(currentGroup ? { nodeId, groupId: currentGroup.id } : { nodeId })
    if (childViewId) {
      if (subviewLinksFromNodes.has(childViewId)) {
        throw dslError(lineNo, `子图 ${childViewId} 被多个节点关联`)
      }
      subviewLinksFromNodes.set(childViewId, { nodeId, viewId: currentView.id, lineNo })
    }
    lastDefinedNode = nodeEntry
    lastDefinedNodeHasSummary = pipeIdx >= 0
  }

  if (!views.length) {
    throw new DslError('invalid_data', 'DSL 至少需要定义一个 `## view`')
  }
  const rootView = views[0]
  if (!mapTitle) {
    mapTitle = rootView.title
  }

  for (const v of views) {
    for (const occ of v.occurrences) {
      if (!nodeMap.has(occ.nodeId)) {
        throw dslError(v.lineNo, `视图 ${v.id} 引用了未定义的节点 @${occ.nodeId}`)
      }
    }
  }

  const viewById = new Map(views.map(v => [v.id, v]))
  for (const [childViewId, link] of subviewLinksFromNodes) {
    if (!viewById.has(childViewId)) {
      throw dslError(link.lineNo, `节点 ${link.nodeId} 指向不存在的子图 ${childViewId}`)
    }
  }

  const finalViews: View[] = []
  const viewLineNumbers: Record<string, number> = {}
  const unboundSubgraphs: Array<{ id: string; lineNo: number }> = []
  const relations: Relation[] = []
  const usedRelationIds = new Set<string>()
  const relationKeyToId = new Map<string, string>()

  const relationKey = (fromNodeId: string, toNodeId: string, type: RelationType, label?: string) =>
    JSON.stringify([fromNodeId, toNodeId, type, label ?? ''])

  for (let idx = 0; idx < views.length; idx++) {
    const v = views[idx]
    viewLineNumbers[v.id] = v.lineNo
    const nodeLink = subviewLinksFromNodes.get(v.id)
    const centerNodeId = v.explicitCenterNodeId ?? nodeLink?.nodeId
    if (v.explicitCenterNodeId && nodeLink && v.explicitCenterNodeId !== nodeLink.nodeId) {
      throw dslError(v.lineNo, `视图 ${v.id} 的中心节点 (${v.explicitCenterNodeId}) 与节点连向 (${nodeLink.nodeId}) 不一致`)
    }
    if (idx > 0 && !centerNodeId) {
      unboundSubgraphs.push({ id: v.id, lineNo: v.lineNo })
    }
    if (centerNodeId) {
      const centerNode = nodeMap.get(centerNodeId)
      if (!centerNode) {
        throw dslError(v.lineNo, `视图 ${v.id} 指定的中心节点 ${centerNodeId} 不存在`)
      }
      if (centerNode.childViewId && centerNode.childViewId !== v.id) {
        throw dslError(v.lineNo, `节点 ${centerNodeId} 已关联其他子图 ${centerNode.childViewId}`)
      }
      centerNode.childViewId = v.id
    }

    let parentViewId: string | null
    if (v.explicitParentViewId !== undefined) {
      parentViewId = v.explicitParentViewId
    } else if (idx === 0) {
      parentViewId = null
    } else if (nodeLink) {
      parentViewId = nodeLink.viewId
    } else if (centerNodeId) {
      parentViewId = nodeMap.get(centerNodeId)!.firstViewId
    } else {
      parentViewId = rootView.id
    }

    const occSet = new Set(v.occurrences.map(o => o.nodeId))
    const relationIds: string[] = []
    for (const edge of v.edgeLines) {
      if (!occSet.has(edge.fromNodeId) || !occSet.has(edge.toNodeId)) {
        throw dslError(
          edge.lineNo,
          `视图 ${v.id} 的连线 ${edge.fromNodeId} -> ${edge.toNodeId} 存在未出现在本视图的端点`,
        )
      }
      const key = relationKey(edge.fromNodeId, edge.toNodeId, edge.type, edge.label)
      let relId = edge.explicitId
      if (relId) {
        const existing = relations.find(r => r.id === relId)
        if (existing) {
          if (relationKey(existing.fromNodeId, existing.toNodeId, existing.type, existing.label) !== key) {
            throw dslError(edge.lineNo, `关系 ID ${relId} 被用于不同端点或类型的连线`)
          }
        } else {
          usedRelationIds.add(relId)
          relations.push({
            id: relId,
            fromNodeId: edge.fromNodeId,
            toNodeId: edge.toNodeId,
            type: edge.type,
            ...(edge.label ? { label: edge.label } : {}),
          })
          if (!relationKeyToId.has(key)) relationKeyToId.set(key, relId)
        }
      } else {
        const reused = relationKeyToId.get(key)
        if (reused) {
          relId = reused
        } else {
          const base = `${edge.fromNodeId}-${edge.type === 'supplement' ? 'sup' : 'to'}-${edge.toNodeId}`
          relId = base
          let suffix = 2
          while (usedRelationIds.has(relId)) {
            relId = `${base}-${suffix++}`
          }
          usedRelationIds.add(relId)
          relations.push({
            id: relId,
            fromNodeId: edge.fromNodeId,
            toNodeId: edge.toNodeId,
            type: edge.type,
            ...(edge.label ? { label: edge.label } : {}),
          })
          relationKeyToId.set(key, relId)
        }
      }
      if (!relationIds.includes(relId)) relationIds.push(relId)
    }

    finalViews.push({
      id: v.id,
      title: v.title,
      parentViewId,
      ...(centerNodeId ? { centerNodeId } : {}),
      groups: v.groups,
      occurrences: v.occurrences,
      relationIds,
    })
  }

  if (options?.requireBoundSubgraphs && unboundSubgraphs.length > 0) {
    const diagnostics: Diagnostic[] = unboundSubgraphs.map(item => ({
      path: `dsl:${item.lineNo}`,
      code: 'unbound_subgraph',
      message: `子图 ${item.id} 未绑定到任何父节点，侧栏将无法下钻；请在父视图节点后添加 \`-> sub:${item.id}\` 或在子图头注明 \`(of <nodeId>)\``,
    }))
    const list = unboundSubgraphs.map(item => `${item.id}（第 ${item.lineNo} 行）`).join('、')
    throw new DslError(
      'invalid_data',
      `存在 ${unboundSubgraphs.length} 个未绑定入口节点的子图，侧栏无法下钻：${list}。请在父视图对应节点后加 \`-> sub:<子图ID>\` 或在子图头注明 \`(of <nodeId>)\``,
      diagnostics,
    )
  }

  const finalNodes = [...nodeMap.values()].map(({ firstViewId: _ignored, ...node }) => node)
  return {
    ...(operationId ? { operationId } : {}),
    viewLineNumbers,
    content: {
      title: mapTitle,
      rootViewId: rootView.id,
      nodes: finalNodes,
      views: finalViews,
      relations,
    },
  }
}

export function formatAtlasDsl(map: KnowledgeMap): string {
  const lines: string[] = [`# ${map.title}`]
  const nodeById = new Map(map.nodes.map(n => [n.id, n]))
  const relById = new Map(map.relations.map(r => [r.id, r]))

  const orderedViews: View[] = []
  const visited = new Set<string>()
  const byParent = new Map<string | null, View[]>()
  for (const v of map.views) {
    const list = byParent.get(v.parentViewId) ?? []
    list.push(v)
    byParent.set(v.parentViewId, list)
  }
  const visit = (v: View) => {
    if (visited.has(v.id)) return
    visited.add(v.id)
    orderedViews.push(v)
    for (const child of byParent.get(v.id) ?? []) visit(child)
  }
  const root = map.views.find(v => v.id === map.rootViewId)
  if (root) visit(root)
  for (const v of map.views) visit(v)

  const emittedNodes = new Set<string>()

  const emitNode = (node: Node) => {
    const sub = node.childViewId ? ` -> sub:${node.childViewId}` : ''
    const safeTitle = escapePipe(node.title)
    const normalizedSummary = node.summary.replace(/\r\n?/g, '\n')
    if (!normalizedSummary) {
      lines.push(`- ${node.id} [${node.icon}, ${node.category}] ${safeTitle}${sub}`)
      return
    }
    const summaryLines = normalizedSummary.split('\n')
    const firstLine = summaryLines[0]
    const firstPart = firstLine ? ` | ${firstLine}` : ' |'
    lines.push(`- ${node.id} [${node.icon}, ${node.category}] ${safeTitle}${sub}${firstPart}`)
    for (const cont of summaryLines.slice(1)) {
      lines.push(cont ? `  > ${cont}` : '  >')
    }
  }

  for (let i = 0; i < orderedViews.length; i++) {
    const v = orderedViews[i]
    lines.push('')
    const metaParts: string[] = []
    if (i > 0) {
      metaParts.push(`parent: ${v.parentViewId ?? 'null'}`)
    }
    if (v.centerNodeId) {
      metaParts.push(`center: ${v.centerNodeId}`)
    }
    const metaSuffix = metaParts.length ? ` (${metaParts.join(', ')})` : ''
    lines.push(`## view ${v.id} | ${v.title}${metaSuffix}`)

    const ungrouped = v.occurrences.filter(o => !o.groupId)
    for (const occ of ungrouped) {
      const node = nodeById.get(occ.nodeId)
      if (!node) continue
      if (emittedNodes.has(node.id)) {
        lines.push(`- @${node.id}`)
      } else {
        emittedNodes.add(node.id)
        emitNode(node)
      }
    }

    for (const group of v.groups) {
      lines.push(`### group ${group.id} | ${group.number} | ${group.title} [${group.category}]`)
      const members = v.occurrences.filter(o => o.groupId === group.id)
      for (const occ of members) {
        const node = nodeById.get(occ.nodeId)
        if (!node) continue
        if (emittedNodes.has(node.id)) {
          lines.push(`- @${node.id}`)
        } else {
          emittedNodes.add(node.id)
          emitNode(node)
        }
      }
    }

    if (v.relationIds.length > 0) {
      lines.push('### edges')
      for (const relId of v.relationIds) {
        const rel = relById.get(relId)
        if (!rel) continue
        const arrow = rel.type === 'supplement' ? '..>' : '->'
        const labelPart = rel.label ? ` : ${rel.label}` : ''
        lines.push(`- [${rel.id}] ${rel.fromNodeId} ${arrow} ${rel.toNodeId}${labelPart}`)
      }
    }
  }

  return `${lines.join('\n')}\n`
}

export function diffMapToChanges(
  current: KnowledgeMap,
  rawTarget: DslMapContent,
  options?: {
    currentNotes?: Record<string, string>
    notesUpdates?: Record<string, string>
    removeNoteIds?: readonly string[]
  },
): Record<string, unknown>[] {
  if (rawTarget.rootViewId !== current.rootViewId) {
    throw new DslError(
      'invalid_data',
      `更新已有导图时根视图 ID 必须保持为 ${current.rootViewId}（当前 DSL 为 ${rawTarget.rootViewId}）`,
    )
  }

  // 对齐关系 ID：若 DSL 省略了 [relId] 但端点/类型/标签与现有关系一致，自动复用原关系 ID，避免误报删除。
  const target: DslMapContent = structuredClone(rawTarget)
  const currentRelById = new Map(current.relations.map(r => [r.id, r]))
  const matchedCurrentRelIds = new Set<string>()
  for (const r of target.relations) {
    if (currentRelById.has(r.id)) matchedCurrentRelIds.add(r.id)
  }
  const relSig = (r: Relation) => JSON.stringify([r.fromNodeId, r.toNodeId, r.type, r.label ?? ''])
  const idRemap = new Map<string, string>()
  for (const r of target.relations) {
    if (currentRelById.has(r.id)) continue
    const sig = relSig(r)
    const reusable = current.relations.find(cr => !matchedCurrentRelIds.has(cr.id) && relSig(cr) === sig)
    if (reusable) {
      idRemap.set(r.id, reusable.id)
      matchedCurrentRelIds.add(reusable.id)
      r.id = reusable.id
    }
  }
  if (idRemap.size > 0) {
    for (const v of target.views) {
      v.relationIds = v.relationIds.map(id => idRemap.get(id) ?? id)
    }
  }

  const changes: Record<string, unknown>[] = []
  const currentNodeById = new Map(current.nodes.map(n => [n.id, n]))
  const targetNodeById = new Map(target.nodes.map(n => [n.id, n]))
  const currentViewById = new Map(current.views.map(v => [v.id, v]))
  const targetViewById = new Map(target.views.map(v => [v.id, v]))

  // 1. 地图标题
  if (target.title !== current.title) {
    changes.push({ op: 'set_map_title', title: target.title })
  }

  // 2. 先解除已删除或变更的子图关联（满足 candidate 先解除再重绑/删节点的约束）
  const detachedChildViews = new Set<string>()
  for (const cn of current.nodes) {
    if (!cn.childViewId) continue
    const tn = targetNodeById.get(cn.id)
    if (!tn || tn.childViewId !== cn.childViewId) {
      changes.push({ op: 'set_child_view', nodeId: cn.id, viewId: null })
      detachedChildViews.add(cn.id)
    }
  }

  // 3. 新增与更新节点
  for (const tn of target.nodes) {
    const cn = currentNodeById.get(tn.id)
    if (!cn) {
      changes.push({
        op: 'add_node',
        node: {
          id: tn.id,
          title: tn.title,
          summary: tn.summary,
          category: tn.category,
          icon: tn.icon,
        },
      })
    } else {
      const fields: Record<string, unknown> = {}
      if (tn.title !== cn.title) fields.title = tn.title
      if (tn.summary !== cn.summary) fields.summary = tn.summary
      if (tn.category !== cn.category) fields.category = tn.category
      if (tn.icon !== cn.icon) fields.icon = tn.icon
      if (Object.keys(fields).length > 0) {
        changes.push({ op: 'update_node', nodeId: tn.id, fields })
      }
    }
  }

  // 4. 新增视图（暂不填 centerNodeId 与 relationIds，避免后续 prune 误删尚未添加的新关系）
  for (const tv of target.views) {
    if (!currentViewById.has(tv.id)) {
      const { centerNodeId: _c, ...viewWithoutCenter } = tv
      changes.push({ op: 'add_view', view: { ...viewWithoutCenter, relationIds: [] } })
    }
  }

  // 5. 更新已有视图（标题/父级、分组、出现位置）
  for (const tv of target.views) {
    const cv = currentViewById.get(tv.id)
    if (!cv) continue

    const vFields: Record<string, unknown> = {}
    if (tv.title !== cv.title) vFields.title = tv.title
    if (tv.parentViewId !== cv.parentViewId) vFields.parentViewId = tv.parentViewId
    if (Object.keys(vFields).length > 0) {
      changes.push({ op: 'update_view', viewId: tv.id, fields: vFields })
    }

    const curGroupById = new Map(cv.groups.map(g => [g.id, g]))
    const tgtGroupById = new Map(tv.groups.map(g => [g.id, g]))
    for (const tg of tv.groups) {
      const cg = curGroupById.get(tg.id)
      if (!cg) {
        changes.push({ op: 'add_group', viewId: tv.id, group: tg })
      } else {
        const gFields: Record<string, unknown> = {}
        if (tg.title !== cg.title) gFields.title = tg.title
        if (tg.number !== cg.number) gFields.number = tg.number
        if (tg.category !== cg.category) gFields.category = tg.category
        if (Object.keys(gFields).length > 0) {
          changes.push({ op: 'update_group', viewId: tv.id, groupId: tg.id, fields: gFields })
        }
      }
    }

    const curOccByNode = new Map(cv.occurrences.map(o => [o.nodeId, o]))
    const tgtOccByNode = new Map(tv.occurrences.map(o => [o.nodeId, o]))
    for (const to of tv.occurrences) {
      const co = curOccByNode.get(to.nodeId)
      if (!co || (co.groupId ?? undefined) !== (to.groupId ?? undefined)) {
        changes.push({
          op: 'put_occurrence',
          viewId: tv.id,
          nodeId: to.nodeId,
          ...(to.groupId ? { groupId: to.groupId } : {}),
        })
      }
    }
    for (const co of cv.occurrences) {
      if (!tgtOccByNode.has(co.nodeId)) {
        changes.push({ op: 'remove_occurrence', viewId: tv.id, nodeId: co.nodeId })
      }
    }
    for (const cg of cv.groups) {
      if (!tgtGroupById.has(cg.id)) {
        changes.push({ op: 'remove_group', viewId: tv.id, groupId: cg.id })
      }
    }
  }

  // 6. 绑定新增或变更的子图关联
  for (const tn of target.nodes) {
    if (!tn.childViewId) continue
    const cn = currentNodeById.get(tn.id)
    if (!cn || cn.childViewId !== tn.childViewId || detachedChildViews.has(tn.id)) {
      changes.push({ op: 'set_child_view', nodeId: tn.id, viewId: tn.childViewId })
    }
  }

  // 7. 关系增改、旧关系删除与视图 relationIds 同步
  const targetRelById = new Map(target.relations.map(r => [r.id, r]))
  for (const tr of target.relations) {
    const cr = currentRelById.get(tr.id)
    if (!cr) {
      changes.push({ op: 'add_relation', relation: tr })
    } else {
      const rFields: Record<string, unknown> = {}
      if (tr.fromNodeId !== cr.fromNodeId) rFields.fromNodeId = tr.fromNodeId
      if (tr.toNodeId !== cr.toNodeId) rFields.toNodeId = tr.toNodeId
      if (tr.type !== cr.type) rFields.type = tr.type
      if ((tr.label ?? '') !== (cr.label ?? '')) rFields.label = tr.label ?? ''
      if (Object.keys(rFields).length > 0) {
        changes.push({ op: 'update_relation', relationId: tr.id, fields: rFields })
      }
    }
  }
  for (const cr of current.relations) {
    if (!targetRelById.has(cr.id)) {
      changes.push({ op: 'remove_relation', relationId: cr.id })
    }
  }
  for (const tv of target.views) {
    const cv = currentViewById.get(tv.id)
    if (!cv) {
      if (tv.relationIds.length > 0) {
        changes.push({ op: 'set_view_relations', viewId: tv.id, relationIds: tv.relationIds })
      }
    } else if (JSON.stringify(cv.relationIds) !== JSON.stringify(tv.relationIds)) {
      changes.push({ op: 'set_view_relations', viewId: tv.id, relationIds: tv.relationIds })
    }
  }

  // 8. 删除已移除的视图与节点
  for (const cv of current.views) {
    if (!targetViewById.has(cv.id)) {
      changes.push({ op: 'delete_view', viewId: cv.id })
    }
  }
  for (const cn of current.nodes) {
    if (!targetNodeById.has(cn.id)) {
      changes.push({ op: 'delete_node', nodeId: cn.id })
    }
  }

  // 9. 仅更新 notesDir 显式提供的节点正文，以及 removeNoteIds 显式要求清空的节点正文
  const currentNotes = options?.currentNotes ?? {}
  const removeSet = new Set(options?.removeNoteIds ?? [])

  if (options?.notesUpdates) {
    assertNoteTargetNodes(Object.keys(options.notesUpdates), target)
    for (const [nodeId, markdown] of Object.entries(options.notesUpdates)) {
      if (removeSet.has(nodeId)) {
        throw new DslError('invalid_data', `节点 ${nodeId} 不能同时出现在 notesDir 与 removeNoteIds 中`)
      }
      if (!markdown.trim()) {
        throw new DslError('invalid_data', `节点 ${nodeId} 的笔记正文不能为空；如需清空请改用 removeNoteIds`)
      }
      if ((currentNotes[nodeId] ?? '') === markdown) continue
      changes.push({ op: 'set_note', nodeId, markdown })
    }
  }

  for (const nodeId of removeSet) {
    if (!targetNodeById.has(nodeId)) {
      throw new DslError('invalid_data', `要清空正文的节点不存在或已在本次结构变更中删除：${nodeId}`)
    }
    const existingNode = currentNodeById.get(nodeId)
    const hasExistingNote = Boolean(existingNode?.notePath || currentNotes[nodeId])
    if (!hasExistingNote) continue
    changes.push({ op: 'remove_note', nodeId })
  }

  return changes
}
