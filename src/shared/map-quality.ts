import { walkTokens } from 'marked'
import type { Group, KnowledgeMap, KnowledgeNode, Relation, View } from './map-types.ts'
import { inlineFormulaSpans, isFormula, lexNote, notePlots } from './note-markdown.ts'
import { mathMarkup } from './note-math.ts'

export type WarningSeverity = 'P0' | 'P1' | 'P2'

export type AtlasWarningCode =
  | 'indented_dsh_plot'
  | 'invalid_katex_syntax'
  | 'view_node_overflow'
  | 'shallow_subgraph'
  | 'group_density_extreme'
  | 'zero_edge_or_spaghetti'
  | 'edge_label_likely_truncated'
  | 'card_text_imbalance'
  | 'subgraph_parent_missing_note'

export interface AtlasWarning {
  code: AtlasWarningCode
  severity: WarningSeverity
  scope: string
  message: string
  fixHint: string
}

export interface WarningReport {
  warnings: AtlasWarning[]
  warningsTruncated?: number
}

export type InspectionMode = 'create' | 'structural' | 'notes_only' | 'insert_note'

export interface WarningInspectionContext {
  mode: InspectionMode
  hasNotesDir: boolean
  hasRemoveNotes: boolean
  previousNotesEmpty: boolean
  notesUpdateCount: number
  touchedNodeIds: Set<string>
  touchedNoteNodeIds: Set<string>
  touchedViewIds: Set<string>
  touchedGroupKeys: Set<string>
  touchedRelationIds: Set<string>
}

export interface Tier1MapMetrics {
  mapId: string
  title: string
  nodeCount: number
  viewCount: number
  groupCount: number
  relationCount: number
  silentBadPlots: number
  invalidKatexCount: number
  healthyViewRatio: number
  healthyGroupRatio: number
  cardFitRatio: number
  edgeLabelFitRatio: number
  nonMonochromeViewRatio: number
  distinctIconCount: number
  parentNoteCoverage: number
  zeroEdgeViews: number
  overloadedNodes: number
  warnings: AtlasWarning[]
}

export interface Tier3MapFeatures {
  viewGroupCount: number
  avgGroupNodeCount: number
  dependencyRatio: number
  supplementRatio: number
  maxSubgraphDepth: number
  crossViewReuseRatio: number
  plotCoverageRatio: number
}

export interface Tier3BatchReport {
  mapCount: number
  boilerplateHeadingRate: number
  crossGenreDispersion: number
  features: Array<{ mapId: string; title: string } & Tier3MapFeatures>
}

export const MAX_WARNINGS = 12

const SEVERITY_ORDER: Record<WarningSeverity, number> = { P0: 0, P1: 1, P2: 2 }

const WIDE_CHAR_RE =
  /[\u3001-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60\uFFE0-\uFFE6]/

function readBracedGroup(source: string, start: number): { content: string; end: number } | undefined {
  let cursor = start
  while (cursor < source.length && /\s/.test(source[cursor])) cursor++
  if (source[cursor] !== '{') return undefined
  let depth = 0
  const bodyStart = cursor + 1
  for (let i = cursor; i < source.length; i++) {
    const ch = source[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        return { content: source.slice(bodyStart, i), end: i + 1 }
      }
    }
  }
  return undefined
}

function replaceLatexCommandWithArgs(tex: string): string {
  let out = tex
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    let next = ''
    for (let i = 0; i < out.length; ) {
      if (out.startsWith('\\frac', i) && !/[A-Za-z]/.test(out[i + 5] ?? '')) {
        const num = readBracedGroup(out, i + 5)
        const den = num ? readBracedGroup(out, num.end) : undefined
        if (num && den) {
          next += `${num.content}/${den.content}`
          i = den.end
          changed = true
          continue
        }
      }
      if (out.startsWith('\\sqrt', i) && !/[A-Za-z]/.test(out[i + 5] ?? '')) {
        let pos = i + 5
        while (pos < out.length && /\s/.test(out[pos])) pos++
        if (out[pos] === '[') {
          const closeBracket = out.indexOf(']', pos + 1)
          if (closeBracket >= 0) pos = closeBracket + 1
        }
        const arg = readBracedGroup(out, pos)
        if (arg) {
          next += `√${arg.content}`
          i = arg.end
          changed = true
          continue
        }
      }
      next += out[i]
      i++
    }
    out = next
    if (!changed) break
  }
  return out
}

function normalizeFormulaForVisual(tex: string): string {
  let s = replaceLatexCommandWithArgs(tex)
  s = s.replace(/\\(?:lvert|rvert|mid)\b/g, '|')
  s = s.replace(/\\(?:lVert|rVert)\b/g, '‖')
  s = s.replace(
    /\\(?:left|right|big|Big|bigg|Bigg|bigl|bigr|Bigl|Bigr|text|textrm|textbf|textit|mathrm|mathbf|mathit|mathcal|mathbb|mathsf|mathtt|operatorname)\b/g,
    '',
  )
  s = s.replace(/\\[A-Za-z]+/g, 'x')
  s = s.replace(/\\[^A-Za-z\s]/g, 'x')
  s = s.replace(/[{}_^]/g, '')
  return s
}

function stripInlineMarkdownForVisual(segment: string): string {
  return segment
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\*/g, '')
    .replace(/(^|[\s(\[{"'‘“，。；：！？、])_|_(?=$|[\s)\]}"'’”，。；：！？、])/g, '$1')
}

/**
 * 计算行内文本（含 Markdown 与行内 LaTeX）的视觉等效汉字宽度：
 * CJK/全角字符计 1.0，ASCII/半角计 0.5，连续空白折叠计 0.5。
 */
export function visualCharWidth(text: string): number {
  if (!text) return 0
  const spans = inlineFormulaSpans(text)
  let rendered = ''
  if (spans.length === 0) {
    rendered = stripInlineMarkdownForVisual(text)
  } else {
    let cursor = 0
    for (const span of spans) {
      if (span.start > cursor) {
        rendered += stripInlineMarkdownForVisual(text.slice(cursor, span.start))
      }
      rendered += normalizeFormulaForVisual(span.token.tex)
      cursor = span.end
    }
    if (cursor < text.length) {
      rendered += stripInlineMarkdownForVisual(text.slice(cursor))
    }
  }
  const collapsed = rendered.replace(/\s+/g, ' ').trim()
  if (!collapsed) return 0
  let width = 0
  for (const ch of collapsed) {
    if (ch === ' ') width += 0.5
    else if (WIDE_CHAR_RE.test(ch)) width += 1
    else width += 0.5
  }
  return width
}

/**
 * 对原始软告警按 `(code, scope)` 去重、按 `P0 → P1 → P2` 稳定排序，
 * 并按上限截断低优先级条目（全部 `P0` 永远保留）。
 */
export function finalizeWarnings(raw: AtlasWarning[], maxWarnings = MAX_WARNINGS): WarningReport {
  const seen = new Set<string>()
  const deduped: AtlasWarning[] = []
  for (const item of raw) {
    const key = `${item.code}\0${item.scope}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(item)
  }
  deduped.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
  if (deduped.length <= maxWarnings) {
    return { warnings: deduped }
  }
  const p0 = deduped.filter(item => item.severity === 'P0')
  const rest = deduped.filter(item => item.severity !== 'P0')
  const kept = p0.length >= maxWarnings ? p0 : [...p0, ...rest.slice(0, maxWarnings - p0.length)]
  const truncated = deduped.length - kept.length
  return truncated > 0 ? { warnings: kept, warningsTruncated: truncated } : { warnings: kept }
}

export interface IndentedPlotHit {
  line: number
  snippet: string
}

/**
 * 轻量逐行围栏状态机：跳过顶层外层非 `dsh-plot` 代码围栏内所有行，
 * 对比非外层代码块中候选 `dsh-plot` 围栏数与 `notePlots(markdown).length`，定位缩进或引用块内静默退化图块。
 */
export function findIndentedDshPlots(markdown: string): IndentedPlotHit[] {
  if (!markdown || !markdown.includes('dsh-plot')) return []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let outerFence: { char: '`' | '~'; len: number } | null = null
  let inTopPlot: { len: number } | null = null
  let candidateCount = 0
  const indentedHits: IndentedPlotHit[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (outerFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (closeMatch && closeMatch[1][0] === outerFence.char && closeMatch[1].length >= outerFence.len) {
        outerFence = null
      }
      continue
    }
    if (inTopPlot) {
      const closeTicks = /^ {0,3}(`{3,})[ \t]*$/.exec(line)
      if (closeTicks && closeTicks[1].length >= inTopPlot.len) {
        inTopPlot = null
        continue
      }
      if (!line.trim() || /^ {0,3}(?:`{3,}|~{3,})/.test(line)) {
        inTopPlot = null
        // 非闭合结束时当前行可能是另一个顶层围栏，继续向下判断。
        if (!line.trim()) continue
      } else {
        continue
      }
    }

    const topFence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (topFence) {
      const char = topFence[1][0] as '`' | '~'
      const len = topFence[1].length
      const info = topFence[2]
      if (char === '`' && /^dsh-plot[ \t]*$/.test(info)) {
        candidateCount++
        inTopPlot = { len }
        continue
      }
      if (!(char === '`' && info.includes('`'))) {
        outerFence = { char, len }
        continue
      }
    }

    const stripped = line.replace(/^(?:[ \t>]+|(?:[-+*]|\d{1,9}[.)])[ \t]+)+/, '')
    if (stripped !== line && /^`{3,}dsh-plot[ \t]*$/.test(stripped)) {
      candidateCount++
      indentedHits.push({
        line: i + 1,
        snippet: line.trim().slice(0, 60),
      })
    }
  }

  const parsedCount = notePlots(markdown).length
  if (candidateCount <= parsedCount) return []
  return indentedHits.length > 0 ? indentedHits : [{ line: 1, snippet: 'dsh-plot' }]
}

export interface InvalidFormulaHit {
  source: string
  tex: string
  display: boolean
}

function truncateSnippet(raw: string, limit = 60): string {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (compact.length <= limit) return compact
  return `${compact.slice(0, limit - 3)}...`
}

/** 检测行内文本（如 node.title / node.summary）中无法被 KaTeX 同步渲染的公式片段。 */
export function findInvalidKatexInInline(text: string): InvalidFormulaHit[] {
  if (!text || (!text.includes('$') && !text.includes('\\('))) return []
  const hits: InvalidFormulaHit[] = []
  for (const span of inlineFormulaSpans(text)) {
    if (mathMarkup(span.token.tex, false) === null) {
      hits.push({
        source: span.token.source,
        tex: span.token.tex,
        display: false,
      })
    }
  }
  return hits
}

/** 检测 Markdown 节点正文中无法被 KaTeX 同步渲染的行内或块级公式（自动跳过代码块）。 */
export function findInvalidKatexInNote(markdown: string): InvalidFormulaHit[] {
  if (!markdown || (!markdown.includes('$') && !markdown.includes('\\(') && !markdown.includes('\\['))) {
    return []
  }
  const hits: InvalidFormulaHit[] = []
  walkTokens(lexNote(markdown), token => {
    if (!isFormula(token)) return
    const display = token.type === 'formulaBlock'
    if (mathMarkup(token.tex, display) === null) {
      hits.push({
        source: token.source,
        tex: token.tex,
        display,
      })
    }
  })
  return hits
}

function checkNodeP0Warnings(
  node: KnowledgeNode,
  markdown: string,
  checkInline: boolean,
  checkNote: boolean,
): AtlasWarning[] {
  const warnings: AtlasWarning[] = []
  if (checkNote && markdown) {
    const plotHits = findIndentedDshPlots(markdown)
    if (plotHits.length > 0) {
      const first = plotHits[0]
      warnings.push({
        code: 'indented_dsh_plot',
        severity: 'P0',
        scope: `node:${node.id}`,
        message: `节点 ${node.id} 正文第 ${first.line} 行存在缩进或位于引用块内的 dsh-plot 图块（${first.snippet}），前端将静默退化为普通代码块。`,
        fixHint: '请将该 dsh-plot 围栏取消缩进并移至 Markdown 顶层，前后各保留一个空行。',
      })
    }
  }

  const invalidInline = checkInline
    ? [...findInvalidKatexInInline(node.title), ...findInvalidKatexInInline(node.summary)]
    : []
  const invalidNote = checkNote ? findInvalidKatexInNote(markdown) : []
  const allInvalid = [...invalidInline, ...invalidNote]
  if (allInvalid.length > 0) {
    const snippet = truncateSnippet(allInvalid[0].source, 60)
    warnings.push({
      code: 'invalid_katex_syntax',
      severity: 'P0',
      scope: `node:${node.id}`,
      message: `节点 ${node.id} 包含无法渲染的 LaTeX 公式片段（共 ${allInvalid.length} 处，首个：${snippet}）。`,
      fixHint:
        '请修正出错的 LaTeX 语法（核对括号匹配、命令拼写与定界符）；若在节点标题中书写绝对值、范数或条件竖线，请改用 \\lvert/\\lVert/\\mid。',
    })
  }
  return warnings
}

function buildViewRelations(view: View, relById: ReadonlyMap<string, Relation>): Relation[] {
  const result: Relation[] = []
  for (const id of view.relationIds) {
    const rel = relById.get(id)
    if (rel) result.push(rel)
  }
  return result
}

function checkViewP1Warnings(
  map: KnowledgeMap,
  view: View,
  relById: ReadonlyMap<string, Relation>,
  includeViewLevel: boolean,
  touchedGroupKeys?: ReadonlySet<string>,
): AtlasWarning[] {
  const warnings: AtlasWarning[] = []
  const nodeCount = view.occurrences.length

  if (includeViewLevel) {
    if (nodeCount > 20) {
      const siftingNote =
        nodeCount > 25 ? '；当前已超过 25 个节点，布局引擎将自动缩减 Sifting 寻优轮数导致排布精度降级' : ''
      warnings.push({
        code: 'view_node_overflow',
        severity: 'P1',
        scope: `view:${view.id}`,
        message: `视图 ${view.id} 当前有 ${nodeCount} 个节点，超过单页默认推荐上限 20 个${siftingNote}。`,
        fixHint: '除非用户明确要求同页平铺，否则建议将复杂分支拆出为 `-> sub:<子图ID>` 子图，保持单视图 8–16 节点。',
      })
    }

    if (view.id !== map.rootViewId && nodeCount <= 2) {
      warnings.push({
        code: 'shallow_subgraph',
        severity: 'P1',
        scope: `view:${view.id}`,
        message: `非根子图 ${view.id} 仅包含 ${nodeCount} 个节点，层次过浅，会造成额外点击下钻跳转。`,
        fixHint: '建议将该子图扩充至至少 4 个实质子节点，或合并回父视图与父节点正文。',
      })
    }
  }

  const groupMemberCounts = new Map<string, number>()
  for (const g of view.groups) groupMemberCounts.set(g.id, 0)
  let ungroupedCount = 0
  for (const occ of view.occurrences) {
    if (occ.groupId && groupMemberCounts.has(occ.groupId)) {
      groupMemberCounts.set(occ.groupId, (groupMemberCounts.get(occ.groupId) ?? 0) + 1)
    } else {
      ungroupedCount++
    }
  }

  for (const g of view.groups) {
    const key = `${view.id}/${g.id}`
    if (!includeViewLevel && touchedGroupKeys && !touchedGroupKeys.has(key)) continue
    const count = groupMemberCounts.get(g.id) ?? 0
    if (count >= 8) {
      warnings.push({
        code: 'group_density_extreme',
        severity: 'P1',
        scope: `group:${key}`,
        message: `分组 ${key} 堆积了 ${count} 个节点（>= 8），3 列布局将纵向拉长并增加跨行连线拥挤。`,
        fixHint: '建议将该大组拆分为 2 个语义清晰的相邻分组（每组 2–6 个节点），或下沉次要概念进子图。',
      })
    }
  }

  if (includeViewLevel) {
    const singleCardGroups = view.groups.filter(g => (groupMemberCounts.get(g.id) ?? 0) === 1)
    const densityReasons: string[] = []
    if (singleCardGroups.length >= 3) {
      densityReasons.push(`存在 ${singleCardGroups.length} 个单卡分组（>= 3）`)
    }
    if (ungroupedCount >= 6) {
      densityReasons.push(`未分组节点达 ${ungroupedCount} 个（>= 6）`)
    }
    if (densityReasons.length > 0) {
      warnings.push({
        code: 'group_density_extreme',
        severity: 'P1',
        scope: `view:${view.id}`,
        message: `视图 ${view.id} 分组粒度失衡：${densityReasons.join('，')}。`,
        fixHint: '建议合并过碎的单卡分组并按职责/阶段为未分组节点划入 2–5 个分组（每组 2–6 个节点）。',
      })
    }

    const viewRels = buildViewRelations(view, relById)
    const edgeCount = viewRels.length
    const topoReasons: string[] = []
    if (nodeCount >= 5 && edgeCount === 0) {
      topoReasons.push(`${nodeCount} 个节点间没有任何连线（零连线卡片墙）`)
    }
    if (nodeCount >= 4 && edgeCount / nodeCount > 2.2) {
      topoReasons.push(`连线密度达 ${(edgeCount / nodeCount).toFixed(2)}（> 2.2）`)
    }
    if (topoReasons.length > 0) {
      warnings.push({
        code: 'zero_edge_or_spaghetti',
        severity: 'P1',
        scope: `view:${view.id}`,
        message: `视图 ${view.id} 拓扑失衡：${topoReasons.join('，')}。`,
        fixHint:
          nodeCount >= 5 && edgeCount === 0
            ? '请核查真实前置或补充关系并补全主干连线（避免按位置相邻编造因果）。'
            : '请收敛跨组连线到少数接口节点、剔除可由传递推导或纯位置相邻的冗余边。',
      })
    }

    const degreeByNode = new Map<string, number>()
    for (const rel of viewRels) {
      degreeByNode.set(rel.fromNodeId, (degreeByNode.get(rel.fromNodeId) ?? 0) + 1)
      degreeByNode.set(rel.toNodeId, (degreeByNode.get(rel.toNodeId) ?? 0) + 1)
    }
    for (const occ of view.occurrences) {
      const deg = degreeByNode.get(occ.nodeId) ?? 0
      if (deg >= 6) {
        warnings.push({
          code: 'zero_edge_or_spaghetti',
          severity: 'P1',
          scope: `node:${view.id}/${occ.nodeId}`,
          message: `节点 ${occ.nodeId} 在视图 ${view.id} 内的总连线度数达到 ${deg}（>= 6），易成为交叉拥堵热点。`,
          fixHint: '建议把次要连接下沉为子图内关系或收拢为单组接口连接，将单节点总度数控制在 5 以内。',
        })
      }
    }
  }

  return warnings
}

function checkEdgeLabelWarning(rel: Relation): AtlasWarning | undefined {
  const label = rel.label?.trim()
  if (!label) return undefined
  const width = visualCharWidth(label)
  if (width > 7) {
    return {
      code: 'edge_label_likely_truncated',
      severity: 'P2',
      scope: `relation:${rel.id}`,
      message: `连线 ${rel.fromNodeId} -> ${rel.toNodeId} 的标签「${truncateSnippet(label, 24)}」视觉宽度约 ${width.toFixed(1)} 汉字（> 7），在 91px 列间距内可能被截断。`,
      fixHint: '请将连线标签精简为 2–6 汉字短语，或当标题已能自明时直接省略标签。',
    }
  }
  return undefined
}

function checkNodeCardWarning(node: KnowledgeNode): AtlasWarning | undefined {
  const titleWidth = visualCharWidth(node.title)
  const summaryWidth = visualCharWidth(node.summary)
  const reasons: string[] = []
  if (titleWidth > 16) reasons.push(`标题视觉宽度约 ${titleWidth.toFixed(1)} 汉字（> 16）`)
  if (summaryWidth > 75) reasons.push(`摘要视觉宽度约 ${summaryWidth.toFixed(1)} 汉字（> 75）`)
  if (reasons.length === 0) return undefined
  return {
    code: 'card_text_imbalance',
    severity: 'P2',
    scope: `node:${node.id}`,
    message: `节点 ${node.id} 在 236px 窄卡片上文案偏长：${reasons.join('，')}。`,
    fixHint: '建议将标题凝练为 4–12 汉字、摘要控制在 20–55 汉字，把长解释或完整推导下沉至节点正文。',
  }
}

function checkGroupCardRangeWarning(
  view: View,
  group: Group,
  nodeById: ReadonlyMap<string, KnowledgeNode>,
): AtlasWarning | undefined {
  const widths: number[] = []
  for (const occ of view.occurrences) {
    if (occ.groupId !== group.id) continue
    const node = nodeById.get(occ.nodeId)
    if (node) widths.push(visualCharWidth(node.summary))
  }
  if (widths.length < 2) return undefined
  const range = Math.max(...widths) - Math.min(...widths)
  if (range <= 50) return undefined
  return {
    code: 'card_text_imbalance',
    severity: 'P2',
    scope: `group:${view.id}/${group.id}`,
    message: `分组 ${view.id}/${group.id} 内卡片摘要视觉宽度极差达 ${range.toFixed(1)} 汉字（> 50），会撑高整行造成明显留白失衡。`,
    fixHint: '请让同组各卡片摘要保持相近篇幅（20–55 汉字），并将详述下沉至各自正文。',
  }
}

function checkParentMissingNoteWarning(
  node: KnowledgeNode,
  notes: Record<string, string>,
): AtlasWarning | undefined {
  if (!node.childViewId) return undefined
  const hasNote = Boolean(node.notePath && (notes[node.id] ?? '').trim())
  if (hasNote) return undefined
  return {
    code: 'subgraph_parent_missing_note',
    severity: 'P2',
    scope: `node:${node.id}`,
    message: `带子图的父节点 ${node.id}（childViewId: ${node.childViewId}）缺少总览正文，单击卡片时详情区将留空。`,
    fixHint: `建议为 ${node.id} 补充总览正文（模块定位、子图索引、边界契约或核心结论），不要只依赖下钻子图。`,
  }
}

/** 根据调用上下文与增量作用域收集全部触发的软告警，并完成去重、排序与上限截断。 */
export function collectWarningsWithContext(
  map: KnowledgeMap,
  notes: Record<string, string>,
  context: WarningInspectionContext,
): WarningReport {
  const raw: AtlasWarning[] = []
  const nodeById = new Map(map.nodes.map(n => [n.id, n]))
  const relById = new Map(map.relations.map(r => [r.id, r]))

  // 1. P0 内容与公式传感器
  if (context.mode === 'create') {
    for (const node of map.nodes) {
      raw.push(...checkNodeP0Warnings(node, notes[node.id] ?? '', true, context.hasNotesDir))
    }
  } else if (context.mode === 'structural') {
    const checkSet = new Set([...context.touchedNodeIds, ...context.touchedNoteNodeIds])
    for (const nodeId of checkSet) {
      const node = nodeById.get(nodeId)
      if (!node) continue
      raw.push(
        ...checkNodeP0Warnings(
          node,
          notes[node.id] ?? '',
          context.touchedNodeIds.has(nodeId),
          context.touchedNoteNodeIds.has(nodeId),
        ),
      )
    }
  } else {
    // notes_only / insert_note：仅对受影响正文节点跑 P0 正文检查
    for (const nodeId of context.touchedNoteNodeIds) {
      const node = nodeById.get(nodeId)
      if (!node) continue
      raw.push(...checkNodeP0Warnings(node, notes[node.id] ?? '', false, true))
    }
  }

  // 2. P1 视图/分组/拓扑 与 P2 卡片/边标签传感器（create 全量；structural 仅增量触及对象）
  if (context.mode === 'create') {
    for (const view of map.views) {
      raw.push(...checkViewP1Warnings(map, view, relById, true))
      for (const group of view.groups) {
        const w = checkGroupCardRangeWarning(view, group, nodeById)
        if (w) raw.push(w)
      }
    }
    for (const node of map.nodes) {
      const w = checkNodeCardWarning(node)
      if (w) raw.push(w)
    }
    for (const rel of map.relations) {
      const w = checkEdgeLabelWarning(rel)
      if (w) raw.push(w)
    }
  } else if (context.mode === 'structural') {
    for (const view of map.views) {
      const viewTouched = context.touchedViewIds.has(view.id)
      const hasGroupInView = view.groups.some(g => context.touchedGroupKeys.has(`${view.id}/${g.id}`))
      if (viewTouched || hasGroupInView) {
        raw.push(...checkViewP1Warnings(map, view, relById, viewTouched, context.touchedGroupKeys))
      }
      for (const group of view.groups) {
        const groupHasTouchedNode = view.occurrences.some(
          occ => occ.groupId === group.id && context.touchedNodeIds.has(occ.nodeId),
        )
        if (viewTouched || context.touchedGroupKeys.has(`${view.id}/${group.id}`) || groupHasTouchedNode) {
          const w = checkGroupCardRangeWarning(view, group, nodeById)
          if (w) raw.push(w)
        }
      }
    }
    for (const nodeId of context.touchedNodeIds) {
      const node = nodeById.get(nodeId)
      if (!node) continue
      const w = checkNodeCardWarning(node)
      if (w) raw.push(w)
    }
    for (const relId of context.touchedRelationIds) {
      const rel = relById.get(relId)
      if (!rel) continue
      const w = checkEdgeLabelWarning(rel)
      if (w) raw.push(w)
    }
  }

  // 3. P2 带子图父节点缺正文传感器（防误报：create 无 notesDir 豁免；insert_note 不运行；首批批量正文查全图）
  if (context.mode === 'create') {
    if (context.hasNotesDir) {
      for (const node of map.nodes) {
        const w = checkParentMissingNoteWarning(node, notes)
        if (w) raw.push(w)
      }
    }
  } else if (context.mode === 'notes_only') {
    if (context.previousNotesEmpty || context.notesUpdateCount >= 2) {
      for (const node of map.nodes) {
        const w = checkParentMissingNoteWarning(node, notes)
        if (w) raw.push(w)
      }
    } else {
      for (const nodeId of context.touchedNodeIds) {
        const node = nodeById.get(nodeId)
        if (!node) continue
        const w = checkParentMissingNoteWarning(node, notes)
        if (w) raw.push(w)
      }
    }
  } else if (context.mode === 'structural' && (context.hasNotesDir || context.hasRemoveNotes)) {
    if (context.previousNotesEmpty || context.notesUpdateCount >= 2) {
      for (const node of map.nodes) {
        const w = checkParentMissingNoteWarning(node, notes)
        if (w) raw.push(w)
      }
    } else {
      const checkSet = new Set([...context.touchedNodeIds, ...context.touchedNoteNodeIds])
      for (const nodeId of checkSet) {
        const node = nodeById.get(nodeId)
        if (!node) continue
        const w = checkParentMissingNoteWarning(node, notes)
        if (w) raw.push(w)
      }
    }
  }

  return finalizeWarnings(raw)
}

/** 计算单张落盘导图的 Tier 1 确定性质量指标与全量软告警。 */
export function computeTier1Metrics(map: KnowledgeMap, notes: Record<string, string>): Tier1MapMetrics {
  const relById = new Map(map.relations.map(r => [r.id, r]))
  const nodeById = new Map(map.nodes.map(n => [n.id, n]))

  let silentBadPlots = 0
  let invalidKatexCount = 0
  for (const node of map.nodes) {
    const md = notes[node.id] ?? ''
    silentBadPlots += findIndentedDshPlots(md).length
    invalidKatexCount +=
      findInvalidKatexInInline(node.title).length +
      findInvalidKatexInInline(node.summary).length +
      findInvalidKatexInNote(md).length
  }

  let healthyViews = 0
  let nonMonochromeViews = 0
  let totalGroups = 0
  let healthyGroups = 0
  let zeroEdgeViews = 0
  let overloadedNodes = 0

  const maxRangeByNode = new Map<string, number>()

  for (const view of map.views) {
    const count = view.occurrences.length
    if (count <= 20 && (view.id === map.rootViewId || count >= 4)) healthyViews++

    const viewCategories = new Set<string>()
    for (const occ of view.occurrences) {
      const node = nodeById.get(occ.nodeId)
      if (node) viewCategories.add(node.category)
    }
    if (viewCategories.size >= 2 && viewCategories.size <= 4) nonMonochromeViews++

    const memberIdsByGroup = new Map<string, string[]>()
    for (const g of view.groups) memberIdsByGroup.set(g.id, [])
    for (const occ of view.occurrences) {
      if (occ.groupId && memberIdsByGroup.has(occ.groupId)) {
        memberIdsByGroup.get(occ.groupId)!.push(occ.nodeId)
      }
    }

    for (const g of view.groups) {
      totalGroups++
      const members = memberIdsByGroup.get(g.id) ?? []
      if (members.length >= 2 && members.length <= 6) healthyGroups++
      if (members.length >= 2) {
        const widths = members.map(id => visualCharWidth(nodeById.get(id)?.summary ?? ''))
        const range = Math.max(...widths) - Math.min(...widths)
        for (const id of members) {
          maxRangeByNode.set(id, Math.max(maxRangeByNode.get(id) ?? 0, range))
        }
      }
    }

    const viewRels = buildViewRelations(view, relById)
    if (count >= 5 && viewRels.length === 0) zeroEdgeViews++
    const degMap = new Map<string, number>()
    for (const rel of viewRels) {
      degMap.set(rel.fromNodeId, (degMap.get(rel.fromNodeId) ?? 0) + 1)
      degMap.set(rel.toNodeId, (degMap.get(rel.toNodeId) ?? 0) + 1)
    }
    for (const occ of view.occurrences) {
      if ((degMap.get(occ.nodeId) ?? 0) >= 6) overloadedNodes++
    }
  }

  let fitCards = 0
  for (const node of map.nodes) {
    const tw = visualCharWidth(node.title)
    const sw = visualCharWidth(node.summary)
    const range = maxRangeByNode.get(node.id) ?? 0
    if (tw <= 12 && sw >= 18 && sw <= 60 && range <= 40) fitCards++
  }

  const labeledRelations = map.relations.filter(r => Boolean(r.label?.trim()))
  const fitLabels = labeledRelations.filter(r => visualCharWidth(r.label!.trim()) <= 6).length

  const distinctIconCount = new Set(map.nodes.map(n => n.icon)).size
  const parentNodes = map.nodes.filter(n => Boolean(n.childViewId))
  const coveredParents = parentNodes.filter(n => Boolean(n.notePath && (notes[n.id] ?? '').trim())).length

  const fullContext: WarningInspectionContext = {
    mode: 'create',
    hasNotesDir: true,
    hasRemoveNotes: false,
    previousNotesEmpty: true,
    notesUpdateCount: Object.keys(notes).length,
    touchedNodeIds: new Set(map.nodes.map(n => n.id)),
    touchedNoteNodeIds: new Set(map.nodes.map(n => n.id)),
    touchedViewIds: new Set(map.views.map(v => v.id)),
    touchedGroupKeys: new Set(map.views.flatMap(v => v.groups.map(g => `${v.id}/${g.id}`))),
    touchedRelationIds: new Set(map.relations.map(r => r.id)),
  }

  const { warnings } = collectWarningsWithContext(map, notes, fullContext)

  return {
    mapId: map.id,
    title: map.title,
    nodeCount: map.nodes.length,
    viewCount: map.views.length,
    groupCount: totalGroups,
    relationCount: map.relations.length,
    silentBadPlots,
    invalidKatexCount,
    healthyViewRatio: map.views.length > 0 ? healthyViews / map.views.length : 1,
    healthyGroupRatio: totalGroups > 0 ? healthyGroups / totalGroups : 1,
    cardFitRatio: map.nodes.length > 0 ? fitCards / map.nodes.length : 1,
    edgeLabelFitRatio: labeledRelations.length > 0 ? fitLabels / labeledRelations.length : 1,
    nonMonochromeViewRatio: map.views.length > 0 ? nonMonochromeViews / map.views.length : 1,
    distinctIconCount,
    parentNoteCoverage: parentNodes.length > 0 ? coveredParents / parentNodes.length : 1,
    zeroEdgeViews,
    overloadedNodes,
    warnings,
  }
}

const BOILERPLATE_GROUP_RE =
  /^(?:总览|概述|背景|背景介绍|简介|导论|引言|核心原理|核心内容|主要内容|应用场景|实际应用|总结|小结|总结与展望|展望)$/

function isBoilerplateGroupHeading(title: string): boolean {
  const cleaned = title
    .trim()
    .replace(/^(?:第[一二三四五六七八九十\d]+[部分章节点]|[\d一二三四五六七八九十]+[.\s、:：)]+)/, '')
    .trim()
  return BOILERPLATE_GROUP_RE.test(cleaned)
}

function computeMaxSubgraphDepth(map: KnowledgeMap): number {
  const childrenByView = new Map<string, string[]>()
  for (const v of map.views) {
    if (!v.parentViewId) continue
    const list = childrenByView.get(v.parentViewId) ?? []
    list.push(v.id)
    childrenByView.set(v.parentViewId, list)
  }
  let maxDepth = 0
  const visited = new Set<string>()
  const dfs = (viewId: string, depth: number) => {
    if (visited.has(viewId)) return
    visited.add(viewId)
    if (depth > maxDepth) maxDepth = depth
    for (const child of childrenByView.get(viewId) ?? []) {
      dfs(child, depth + 1)
    }
  }
  dfs(map.rootViewId, 0)
  return maxDepth
}

function computeMapTier3Features(map: KnowledgeMap, notes: Record<string, string>): Tier3MapFeatures {
  let totalGroups = 0
  let totalGroupedOccurrences = 0
  const viewIdsByNode = new Map<string, Set<string>>()

  for (const view of map.views) {
    totalGroups += view.groups.length
    const groupIds = new Set(view.groups.map(g => g.id))
    for (const occ of view.occurrences) {
      if (occ.groupId && groupIds.has(occ.groupId)) totalGroupedOccurrences++
      let set = viewIdsByNode.get(occ.nodeId)
      if (!set) {
        set = new Set()
        viewIdsByNode.set(occ.nodeId, set)
      }
      set.add(view.id)
    }
  }

  let depCount = 0
  let supCount = 0
  for (const rel of map.relations) {
    if (rel.type === 'dependency') depCount++
    else if (rel.type === 'supplement') supCount++
  }

  const reusedNodes = [...viewIdsByNode.values()].filter(s => s.size > 1).length
  const plotNodes = map.nodes.filter(n => {
    const md = notes[n.id] ?? ''
    return notePlots(md).some(p => Boolean(p.data))
  }).length

  return {
    viewGroupCount: map.views.length > 0 ? totalGroups / map.views.length : 0,
    avgGroupNodeCount: totalGroups > 0 ? totalGroupedOccurrences / totalGroups : 0,
    dependencyRatio: map.relations.length > 0 ? depCount / map.relations.length : 0,
    supplementRatio: map.relations.length > 0 ? supCount / map.relations.length : 0,
    maxSubgraphDepth: computeMaxSubgraphDepth(map),
    crossViewReuseRatio: map.nodes.length > 0 ? reusedNodes / map.nodes.length : 0,
    plotCoverageRatio: map.nodes.length > 0 ? plotNodes / map.nodes.length : 0,
  }
}

/** 计算多图批次的 Tier 3 反模板化指标：分组套壳率与 7 维 Z-score 标准化跨题材拓扑离散度。 */
export function computeTier3BatchReport(
  entries: ReadonlyArray<{ map: KnowledgeMap; notes: Record<string, string> }>,
): Tier3BatchReport {
  let totalGroups = 0
  let boilerplateGroups = 0
  const featureRows: Array<{ mapId: string; title: string } & Tier3MapFeatures> = []

  for (const entry of entries) {
    for (const view of entry.map.views) {
      for (const group of view.groups) {
        totalGroups++
        if (isBoilerplateGroupHeading(group.title)) boilerplateGroups++
      }
    }
    featureRows.push({
      mapId: entry.map.id,
      title: entry.map.title,
      ...computeMapTier3Features(entry.map, entry.notes),
    })
  }

  let crossGenreDispersion = 0
  if (featureRows.length >= 2) {
    const dims: Array<keyof Tier3MapFeatures> = [
      'viewGroupCount',
      'avgGroupNodeCount',
      'dependencyRatio',
      'supplementRatio',
      'maxSubgraphDepth',
      'crossViewReuseRatio',
      'plotCoverageRatio',
    ]
    const n = featureRows.length
    const zVectors = featureRows.map(() => new Array<number>(dims.length).fill(0))

    for (let d = 0; d < dims.length; d++) {
      const key = dims[d]
      const values = featureRows.map(r => r[key])
      const mean = values.reduce((acc, v) => acc + v, 0) / n
      const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n
      const std = Math.sqrt(variance)
      for (let i = 0; i < n; i++) {
        zVectors[i][d] = std > 1e-9 ? (values[i] - mean) / std : 0
      }
    }

    let sumDist = 0
    let pairCount = 0
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let sq = 0
        for (let d = 0; d < dims.length; d++) {
          const diff = zVectors[i][d] - zVectors[j][d]
          sq += diff * diff
        }
        sumDist += Math.sqrt(sq)
        pairCount++
      }
    }
    crossGenreDispersion = pairCount > 0 ? sumDist / pairCount : 0
  }

  return {
    mapCount: entries.length,
    boilerplateHeadingRate: totalGroups > 0 ? boilerplateGroups / totalGroups : 0,
    crossGenreDispersion,
    features: featureRows,
  }
}
