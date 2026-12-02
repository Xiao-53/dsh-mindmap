import { ATLAS_ID_RE, categories, icons } from './authoring-policy.ts'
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

const ID_RE = ATLAS_ID_RE
const CATEGORIES = new Set<Category>(categories)
const ICONS = new Set<IconName>(icons)
const PARTIAL_DIRECTIVE_RE = /^<!--\s*atlas-dsl\s*:\s*partial(?:\s+views=([A-Za-z0-9_,\s-]+))?\s*-->$/i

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
  hasExplicitTitle: boolean
  definedNodeIds: string[]
  explicitViewParents: Record<string, string | null | undefined>
  explicitViewCenters: Record<string, string | undefined>
  partialViewIds?: string[]
  viewLineNumbers: Record<string, number>
}

export interface ParseAtlasDslOptions {
  /** 严格要求所有非根子图必须通过父节点 `-> sub:<id>` 或子图头 `(of <nodeId>)` 绑定入口节点（防止生成无法下钻的孤儿视图）。 */
  requireBoundSubgraphs?: boolean
  /** 允许保持未绑定的已有历史视图 ID（修改模式：已有历史视图可保留，新增未绑定子图仍拦截）。 */
  allowUnboundViewIds?: ReadonlySet<string>
  /** 视图级局部 DSL 解析上下文：允许 `- @nodeId`、`-> sub:<id>` 与 `(center: <id>)` 引用基线图中的既有对象。 */
  partial?: {
    rootViewId: string
    knownNodeIds: ReadonlySet<string>
    knownViewIds: ReadonlySet<string>
  }
}

export interface FormatAtlasDslOptions {
  /** 仅导出指定视图的局部 DSL（未提供或为空数组时导出整图）。 */
  viewIds?: readonly string[]
}

export function extractPartialDirectiveViewIds(source: string): string[] | undefined {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const match = PARTIAL_DIRECTIVE_RE.exec(trimmed)
    if (match) {
      return (match[1] ?? '')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
    }
    if (/^##\s+view\s+/i.test(trimmed)) break
  }
  return undefined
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

interface ParsedOccurrenceDraft extends Occurrence {
  lineNo: number
}

interface ParsedViewDraft {
  id: string
  title: string
  explicitParentViewId?: string | null
  explicitCenterNodeId?: string
  groups: Group[]
  occurrences: ParsedOccurrenceDraft[]
  edgeLines: Array<{
    lineNo: number
    explicitId?: string
    fromNodeId: string
    toNodeId: string
    type: RelationType
    label?: string
  }>
  lineNo: number
  invalid?: boolean
}

function isBackslashEscaped(text: string, index: number): boolean {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count++
  return count % 2 !== 0
}

/**
 * 若 `text[start]` 开启了一段受保护的行内代码（`` `...` ``）或数学公式区间
 * （`$...$`、`$$...$$`、`\(...\)`、`\[...\]`），返回该区间闭合后的下一个下标；否则返回 -1。
 */
function scanInlineProtectedSpan(text: string, start: number): number {
  const ch = text[start]

  if (ch === '`' && !isBackslashEscaped(text, start)) {
    let ticks = 1
    while (start + ticks < text.length && text[start + ticks] === '`') ticks++
    const delim = '`'.repeat(ticks)
    let cursor = start + ticks
    while (cursor < text.length) {
      const idx = text.indexOf(delim, cursor)
      if (idx < 0) return -1
      const beforeTick = idx > 0 && text[idx - 1] === '`'
      const afterTick = idx + ticks < text.length && text[idx + ticks] === '`'
      if (!beforeTick && !afterTick) return idx + ticks
      cursor = idx + 1
    }
    return -1
  }

  if (ch === '$' && text[start + 1] === '$' && !isBackslashEscaped(text, start)) {
    for (let cursor = start + 2; cursor < text.length - 1; cursor++) {
      if (text[cursor] === '$' && text[cursor + 1] === '$' && !isBackslashEscaped(text, cursor)) {
        return text.slice(start + 2, cursor).trim() ? cursor + 2 : -1
      }
    }
    return -1
  }

  if (ch === '$' && text[start + 1] !== '$' && !isBackslashEscaped(text, start)) {
    const next = text[start + 1]
    if (!next || /\s/.test(next)) return -1
    if (/^\$\d+(?:[.,]\d+)*[，；。！？：、]/.test(text.slice(start))) return -1
    for (let cursor = start + 1; cursor < text.length; cursor++) {
      if (text[cursor] !== '$') continue
      if (isBackslashEscaped(text, cursor)) continue
      if (text[cursor + 1] === '$') {
        cursor++
        continue
      }
      const inner = text.slice(start + 1, cursor)
      const after = text[cursor + 1] ?? ''
      if (!inner.trim() || /\s$/.test(inner) || /[\d$]/.test(after)) return -1
      return cursor + 1
    }
    return -1
  }

  if (ch === '\\' && !isBackslashEscaped(text, start)) {
    const next = text[start + 1]
    if (next === '(' || next === '[') {
      const close = next === '(' ? '\\)' : '\\]'
      for (let cursor = start + 2; cursor < text.length - 1; cursor++) {
        if (text.startsWith(close, cursor) && !isBackslashEscaped(text, cursor)) {
          return text.slice(start + 2, cursor).trim() ? cursor + 2 : -1
        }
      }
      return -1
    }
  }

  return -1
}

function findUnescapedPipe(text: string, fromIndex = 0): number {
  for (let i = fromIndex; i < text.length; i++) {
    const spanEnd = scanInlineProtectedSpan(text, i)
    if (spanEnd > i) {
      i = spanEnd - 1
      continue
    }
    if (text[i] === '\\' && text[i + 1] === '|') {
      i++
      continue
    }
    if (text[i] === '|') return i
  }
  return -1
}

function splitUnescapedPipes(text: string): string[] {
  const parts: string[] = []
  let start = 0
  while (start <= text.length) {
    const idx = findUnescapedPipe(text, start)
    if (idx < 0) {
      parts.push(text.slice(start))
      break
    }
    parts.push(text.slice(start, idx))
    start = idx + 1
  }
  return parts
}

function escapePipe(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const spanEnd = scanInlineProtectedSpan(text, i)
    if (spanEnd > i) {
      out += text.slice(i, spanEnd)
      i = spanEnd - 1
      continue
    }
    if (text[i] === '|') {
      out += '\\|'
    } else {
      out += text[i]
    }
  }
  return out
}

function unescapePipe(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const spanEnd = scanInlineProtectedSpan(text, i)
    if (spanEnd > i) {
      out += text.slice(i, spanEnd)
      i = spanEnd - 1
      continue
    }
    if (text[i] === '\\' && text[i + 1] === '|') {
      out += '|'
      i++
    } else {
      out += text[i]
    }
  }
  return out
}

interface DiagnosticCollector {
  add(lineNo: number, code: string, message: string): void
  list: Array<{ lineNo: number; diagnostic: Diagnostic }>
}

function createDiagnosticCollector(): DiagnosticCollector {
  const list: Array<{ lineNo: number; diagnostic: Diagnostic }> = []
  return {
    list,
    add(lineNo: number, code: string, message: string) {
      list.push({
        lineNo,
        diagnostic: { path: `dsl:${lineNo}`, code, message },
      })
    },
  }
}

function parseMetaBracket(
  raw: string,
  lineNo: number,
  collector: DiagnosticCollector,
): { category?: Category; icon?: IconName } {
  const tokens = raw
    .split(/[\s,，]+/)
    .map(t => t.trim())
    .filter(Boolean)
  let category: Category | undefined
  let icon: IconName | undefined
  for (const token of tokens) {
    if (CATEGORIES.has(token as Category)) {
      if (category) {
        collector.add(lineNo, 'invalid_dsl', `重复指定 category：${token}（每张卡仅保留一个配色）`)
      } else {
        category = token as Category
      }
    } else if (ICONS.has(token as IconName)) {
      if (icon) {
        collector.add(lineNo, 'invalid_dsl', `重复指定 icon：${token}（每张卡仅保留一个图标）`)
      } else {
        icon = token as IconName
      }
    } else {
      collector.add(
        lineNo,
        'invalid_dsl',
        `未知的节点标签 "${token}"；仅允许 category（${categories.join('/')}）或 icon（${icons.join('/')}）`,
      )
    }
  }
  return { category, icon }
}

function parseViewHeader(
  rest: string,
  lineNo: number,
  collector: DiagnosticCollector,
): {
  id: string
  title: string
  explicitParentViewId?: string | null
  explicitCenterNodeId?: string
  valid: boolean
} {
  let working = rest.trim()
  let explicitParentViewId: string | null | undefined
  let explicitCenterNodeId: string | undefined
  let valid = true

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
        if (!kv) {
          collector.add(lineNo, 'invalid_dsl', `视图元信息语法无效：(${inner})；应为 (parent: <viewId>, center: <nodeId>) 或 (of <nodeId>)`)
          valid = false
          continue
        }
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

  const pipeIdx = findUnescapedPipe(working)
  let id: string
  let title: string
  if (pipeIdx >= 0) {
    id = working.slice(0, pipeIdx).trim()
    title = unescapePipe(working.slice(pipeIdx + 1).trim())
  } else {
    const spaceIdx = working.search(/\s+/)
    if (spaceIdx < 0) {
      id = working
      title = working
    } else {
      id = working.slice(0, spaceIdx).trim()
      title = unescapePipe(working.slice(spaceIdx).trim())
    }
  }
  if (!ID_RE.test(id)) {
    collector.add(lineNo, 'invalid_dsl', `视图 ID 非法：${id || '（空）'}（仅允许字母、数字、下划线或短横线）`)
    valid = false
  }
  if (!title) {
    collector.add(lineNo, 'invalid_dsl', `视图 ${id || '（未命名）'} 缺少标题（格式：## view <id> | <标题>）`)
    valid = false
  }
  return { id, title, explicitParentViewId, explicitCenterNodeId, valid }
}

function parseGroupHeader(
  rest: string,
  lineNo: number,
  nextAutoNumber: number,
  collector: DiagnosticCollector,
): Group | undefined {
  let working = rest.trim()
  let category: Category = 'blue'
  const catMatch = /\s*\[([^\[\]]+)\]\s*$/.exec(working)
  if (catMatch) {
    const rawCat = catMatch[1].trim()
    if (!CATEGORIES.has(rawCat as Category)) {
      collector.add(lineNo, 'invalid_dsl', `分组颜色非法：${rawCat}（应为 ${categories.join('/')}）`)
    } else {
      category = rawCat as Category
    }
    working = working.slice(0, catMatch.index).trim()
  }

  const parts = splitUnescapedPipes(working).map(p => unescapePipe(p.trim()))
  const id = parts[0] ?? ''
  let validId = true
  if (!ID_RE.test(id)) {
    collector.add(lineNo, 'invalid_dsl', `分组 ID 非法：${id || '（空）'}（仅允许字母、数字、下划线或短横线）`)
    validId = false
  }

  let number = String(nextAutoNumber)
  let title = ''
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
    collector.add(lineNo, 'invalid_dsl', `分组 ${id || '（未命名）'} 缺少标题（格式：### group <id> | <标题> [category]）`)
    return validId ? { id, title: id, number, category } : undefined
  }
  if (!title) {
    collector.add(lineNo, 'invalid_dsl', `分组 ${id || '（未命名）'} 标题不能为空`)
  }
  return validId ? { id, title: title || id, number, category } : undefined
}

function buildDslError(
  collector: DiagnosticCollector,
  unboundSubgraphs: ReadonlyArray<{ id: string; lineNo: number }>,
): DslError {
  const ordered = [...collector.list].sort((a, b) => a.lineNo - b.lineNo)
  const diagnostics = ordered.map(item => item.diagnostic)

  if (unboundSubgraphs.length > 0 && diagnostics.every(d => d.code === 'unbound_subgraph')) {
    const list = unboundSubgraphs.map(item => `${item.id}（第 ${item.lineNo} 行）`).join('、')
    return new DslError(
      'invalid_data',
      `存在 ${unboundSubgraphs.length} 个未绑定入口节点的子图，侧栏无法下钻：${list}。请在父视图对应节点后加 \`-> sub:<子图ID>\` 或在子图头注明 \`(of <nodeId>)\``,
      diagnostics,
    )
  }

  if (ordered.length === 1) {
    const only = ordered[0]
    return new DslError('invalid_data', `DSL 第 ${only.lineNo} 行：${only.diagnostic.message}`, diagnostics)
  }

  const lines = ordered.map(item => `- 第 ${item.lineNo} 行：${item.diagnostic.message}`)
  return new DslError(
    'invalid_data',
    `DSL 存在 ${ordered.length} 处错误，请一次性全部修正后重试：\n${lines.join('\n')}`,
    diagnostics,
  )
}

export function parseAtlasDsl(source: string, options?: ParseAtlasDslOptions): ParsedAtlasDsl {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const collector = createDiagnosticCollector()

  let mapTitle = ''
  let hasExplicitTitle = false
  let operationId: string | undefined
  let partialViewIds: string[] | undefined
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
    if (!trimmed) continue

    if (/^<!--[\s\S]*-->$/.test(trimmed)) {
      const partialMatch = PARTIAL_DIRECTIVE_RE.exec(trimmed)
      if (partialMatch && !currentView) {
        partialViewIds = (partialMatch[1] ?? '')
          .split(',')
          .map(item => item.trim())
          .filter(Boolean)
      }
      continue
    }

    // 紧跟在节点定义后的缩进引用行 `  > summary`（支持无损多行摘要与空续行 `  >`）
    const quoteMatch = /^\s*> ?(.*)$/.exec(rawLine)
    if (quoteMatch) {
      if (!lastDefinedNode) {
        collector.add(lineNo, 'invalid_dsl', '摘要续行 `>` 必须紧跟在节点定义行之后')
        continue
      }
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
      if (hasExplicitTitle) {
        collector.add(lineNo, 'invalid_dsl', '地图标题 `# ...` 只能出现一次，请删除多余顶层标题')
        continue
      }
      mapTitle = trimmed.replace(/^#\s+/, '').trim()
      hasExplicitTitle = Boolean(mapTitle)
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
      const parsed = parseViewHeader(viewMatch[1], lineNo, collector)
      if (parsed.id && views.some(v => v.id === parsed.id)) {
        collector.add(lineNo, 'invalid_dsl', `视图 ID 重复：${parsed.id}，请为每个视图使用唯一 ID`)
        currentView = {
          id: `__dup_${parsed.id}_${lineNo}`,
          title: parsed.title || parsed.id,
          explicitParentViewId: parsed.explicitParentViewId,
          explicitCenterNodeId: parsed.explicitCenterNodeId,
          groups: [],
          occurrences: [],
          edgeLines: [],
          lineNo,
          invalid: true,
        }
        currentGroup = undefined
        inEdges = false
        continue
      }
      currentView = {
        id: parsed.valid ? parsed.id : `__invalid_view_${lineNo}`,
        title: parsed.title || parsed.id || `invalid_${lineNo}`,
        explicitParentViewId: parsed.explicitParentViewId,
        explicitCenterNodeId: parsed.explicitCenterNodeId,
        groups: [],
        occurrences: [],
        edgeLines: [],
        lineNo,
        ...(!parsed.valid ? { invalid: true } : {}),
      }
      views.push(currentView)
      currentGroup = undefined
      inEdges = false
      continue
    }

    if (!currentView) {
      collector.add(lineNo, 'invalid_dsl', `在声明任何 \`## view\` 之前出现无法识别的内容：${trimmed}`)
      continue
    }

    // 分组声明 `### group <id> | ...`
    const groupMatch = /^###\s+group\s+(.+)$/i.exec(trimmed)
    if (groupMatch) {
      const group = parseGroupHeader(groupMatch[1], lineNo, currentView.groups.length + 1, collector)
      if (group) {
        if (currentView.groups.some(g => g.id === group.id)) {
          collector.add(lineNo, 'invalid_dsl', `视图 ${currentView.id} 内分组 ID 重复：${group.id}`)
        } else {
          currentView.groups.push(group)
          currentGroup = group
        }
      }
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
      collector.add(lineNo, 'invalid_dsl', `无法解析的行：${trimmed}（期望 \`## view\`、\`### group\`、\`### edges\`、\`- <node>\` 或 \`  > <摘要续行>\`）`)
      continue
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
        collector.add(lineNo, 'invalid_dsl', `连线语法无效：${itemBody}（示例：a -> b 或 a ..> b : 说明）`)
        continue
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
        collector.add(lineNo, 'invalid_dsl', `视图 ${currentView.id} 中节点 ${nodeId} 重复出现`)
        continue
      }
      currentView.occurrences.push(
        currentGroup ? { nodeId, groupId: currentGroup.id, lineNo } : { nodeId, lineNo },
      )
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
      collector.add(lineNo, 'invalid_dsl', `节点定义缺少合法 ID：${itemBody}（格式：- <nodeId> [icon, category] <标题> | <摘要>）`)
      continue
    }
    const nodeId = idTokenMatch[1]
    let titleRest = (idTokenMatch[2] ?? '').trim()
    let category: Category | undefined
    let icon: IconName | undefined

    const metaMatch = /^\[([^\[\]]+)\]\s*(.*)$/.exec(titleRest)
    if (metaMatch) {
      const meta = parseMetaBracket(metaMatch[1], lineNo, collector)
      category = meta.category
      icon = meta.icon
      titleRest = metaMatch[2].trim()
    }

    const unescapedTitle = unescapePipe(titleRest)
    if (!unescapedTitle) {
      collector.add(lineNo, 'invalid_dsl', `节点 ${nodeId} 缺少标题`)
    }
    if (nodeMap.has(nodeId)) {
      collector.add(lineNo, 'invalid_dsl', `节点 ${nodeId} 重复定义；跨视图复用请使用 \`- @${nodeId}\``)
      continue
    }
    if (currentView.occurrences.some(o => o.nodeId === nodeId)) {
      collector.add(lineNo, 'invalid_dsl', `视图 ${currentView.id} 中节点 ${nodeId} 重复出现`)
      continue
    }

    const nodeEntry: DslMapContent['nodes'][number] & { firstViewId: string } = {
      id: nodeId,
      title: unescapedTitle || nodeId,
      summary,
      category: category ?? currentGroup?.category ?? 'blue',
      icon: icon ?? (childViewId ? 'layers' : 'book'),
      ...(childViewId ? { childViewId } : {}),
      firstViewId: currentView.id,
    }
    nodeMap.set(nodeId, nodeEntry)
    currentView.occurrences.push(
      currentGroup ? { nodeId, groupId: currentGroup.id, lineNo } : { nodeId, lineNo },
    )
    if (childViewId) {
      if (subviewLinksFromNodes.has(childViewId)) {
        collector.add(lineNo, 'invalid_dsl', `子图 ${childViewId} 被多个节点关联，请确保每个子图仅有唯一入口父节点`)
      } else {
        subviewLinksFromNodes.set(childViewId, { nodeId, viewId: currentView.id, lineNo })
      }
    }
    lastDefinedNode = nodeEntry
    lastDefinedNodeHasSummary = pipeIdx >= 0
  }

  if (!views.length) {
    collector.add(1, 'invalid_dsl', 'DSL 至少需要定义一个 `## view`')
    throw buildDslError(collector, [])
  }

  const rootView = views[0]
  if (!mapTitle) {
    mapTitle = rootView.title
  }

  const partial = options?.partial
  const effectiveRootViewId = partial?.rootViewId ?? rootView.id
  const allowUnbound = options?.allowUnboundViewIds

  const isKnownNode = (nodeId: string) => nodeMap.has(nodeId) || Boolean(partial?.knownNodeIds.has(nodeId))
  const viewById = new Map(views.filter(v => !v.invalid).map(v => [v.id, v]))
  const isKnownView = (viewId: string) => viewById.has(viewId) || Boolean(partial?.knownViewIds.has(viewId))

  for (const v of views) {
    for (const occ of v.occurrences) {
      if (!isKnownNode(occ.nodeId)) {
        collector.add(occ.lineNo, 'invalid_dsl', `视图 ${v.id} 引用了未定义的节点 @${occ.nodeId}`)
      }
    }
  }

  for (const [childViewId, link] of subviewLinksFromNodes) {
    if (!isKnownView(childViewId)) {
      collector.add(link.lineNo, 'invalid_dsl', `节点 ${link.nodeId} 指向不存在的子图 ${childViewId}`)
    }
  }

  const finalViews: View[] = []
  const viewLineNumbers: Record<string, number> = {}
  const explicitViewParents: Record<string, string | null | undefined> = {}
  const explicitViewCenters: Record<string, string | undefined> = {}
  const unboundSubgraphs: Array<{ id: string; lineNo: number }> = []
  const relations: Relation[] = []
  const usedRelationIds = new Set<string>()
  const relationKeyToId = new Map<string, string>()

  const relationKey = (fromNodeId: string, toNodeId: string, type: RelationType, label?: string) =>
    JSON.stringify([fromNodeId, toNodeId, type, label ?? ''])

  for (let idx = 0; idx < views.length; idx++) {
    const v = views[idx]
    if (v.invalid) continue
    viewLineNumbers[v.id] = v.lineNo
    explicitViewParents[v.id] = v.explicitParentViewId
    explicitViewCenters[v.id] = v.explicitCenterNodeId

    const nodeLink = subviewLinksFromNodes.get(v.id)
    const centerNodeId = v.explicitCenterNodeId ?? nodeLink?.nodeId
    if (v.explicitCenterNodeId && nodeLink && v.explicitCenterNodeId !== nodeLink.nodeId) {
      collector.add(
        v.lineNo,
        'invalid_dsl',
        `视图 ${v.id} 的中心节点 (${v.explicitCenterNodeId}) 与节点连向 (${nodeLink.nodeId}) 不一致`,
      )
    }

    const isRootView = partial ? v.id === effectiveRootViewId : idx === 0
    if (!isRootView && !centerNodeId && options?.requireBoundSubgraphs && !allowUnbound?.has(v.id)) {
      unboundSubgraphs.push({ id: v.id, lineNo: v.lineNo })
      collector.add(
        v.lineNo,
        'unbound_subgraph',
        `子图 ${v.id} 未绑定到任何父节点，侧栏将无法下钻；请在父视图节点后添加 \`-> sub:${v.id}\` 或在子图头注明 \`(of <nodeId>)\``,
      )
    }

    if (centerNodeId) {
      const centerNode = nodeMap.get(centerNodeId)
      if (!centerNode && !partial?.knownNodeIds.has(centerNodeId)) {
        collector.add(v.lineNo, 'invalid_dsl', `视图 ${v.id} 指定的中心节点 ${centerNodeId} 不存在`)
      } else if (centerNode) {
        if (centerNode.childViewId && centerNode.childViewId !== v.id) {
          collector.add(v.lineNo, 'invalid_dsl', `节点 ${centerNodeId} 已关联其他子图 ${centerNode.childViewId}`)
        } else {
          centerNode.childViewId = v.id
        }
      }
    }

    let parentViewId: string | null
    if (v.explicitParentViewId !== undefined) {
      parentViewId = v.explicitParentViewId
    } else if (isRootView) {
      parentViewId = null
    } else if (nodeLink) {
      parentViewId = nodeLink.viewId
    } else if (centerNodeId && nodeMap.has(centerNodeId)) {
      parentViewId = nodeMap.get(centerNodeId)!.firstViewId
    } else {
      parentViewId = effectiveRootViewId
    }

    const occSet = new Set(v.occurrences.map(o => o.nodeId))
    const relationIds: string[] = []
    for (const edge of v.edgeLines) {
      if (!occSet.has(edge.fromNodeId) || !occSet.has(edge.toNodeId)) {
        collector.add(
          edge.lineNo,
          'invalid_dsl',
          `视图 ${v.id} 的连线 ${edge.fromNodeId} -> ${edge.toNodeId} 存在未出现在本视图的端点`,
        )
        continue
      }
      const key = relationKey(edge.fromNodeId, edge.toNodeId, edge.type, edge.label)
      let relId = edge.explicitId
      if (relId) {
        const existing = relations.find(r => r.id === relId)
        if (existing) {
          if (relationKey(existing.fromNodeId, existing.toNodeId, existing.type, existing.label) !== key) {
            collector.add(edge.lineNo, 'invalid_dsl', `关系 ID ${relId} 被用于不同端点或类型的连线`)
            continue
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
      occurrences: v.occurrences.map(({ lineNo: _ignoredLine, ...occ }) => occ),
      relationIds,
    })
  }

  if (collector.list.length > 0) {
    throw buildDslError(collector, unboundSubgraphs)
  }

  const finalNodes = [...nodeMap.values()].map(({ firstViewId: _ignored, ...node }) => node)
  return {
    ...(operationId ? { operationId } : {}),
    hasExplicitTitle,
    definedNodeIds: finalNodes.map(n => n.id),
    explicitViewParents,
    explicitViewCenters,
    ...(partialViewIds !== undefined ? { partialViewIds } : {}),
    viewLineNumbers,
    content: {
      title: mapTitle,
      rootViewId: effectiveRootViewId,
      nodes: finalNodes,
      views: finalViews,
      relations,
    },
  }
}

export function orderViewsCanonical(map: Pick<KnowledgeMap, 'rootViewId' | 'views'>): View[] {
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
  return orderedViews
}

export function formatAtlasDsl(map: KnowledgeMap, options?: FormatAtlasDslOptions): string {
  const requestedSet =
    options?.viewIds && options.viewIds.length > 0 ? new Set(options.viewIds) : undefined
  const allOrderedViews = orderViewsCanonical(map)
  const orderedViews = requestedSet
    ? allOrderedViews.filter(v => requestedSet.has(v.id))
    : allOrderedViews
  const isPartial = Boolean(requestedSet)

  const lines: string[] = [`# ${map.title}`]
  if (isPartial) {
    lines.push(`<!-- atlas-dsl: partial views=${orderedViews.map(v => v.id).join(',')} -->`)
  }

  const nodeById = new Map(map.nodes.map(n => [n.id, n]))
  const relById = new Map(map.relations.map(r => [r.id, r]))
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
    if (v.id !== map.rootViewId || (isPartial && v.parentViewId !== null)) {
      metaParts.push(`parent: ${v.parentViewId ?? 'null'}`)
    }
    if (v.centerNodeId) {
      metaParts.push(`center: ${v.centerNodeId}`)
    }
    const metaSuffix = metaParts.length ? ` (${metaParts.join(', ')})` : ''
    lines.push(`## view ${v.id} | ${escapePipe(v.title)}${metaSuffix}`)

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
      lines.push(`### group ${group.id} | ${group.number} | ${escapePipe(group.title)} [${group.category}]`)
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
