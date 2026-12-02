import { z } from 'zod'
import { canonicalJson } from './fingerprint.ts'
import {
  parsePlotExpression,
  plotExpressionTex,
  plotFraction,
  plotInterpolate,
  samplePlot,
  type Expression,
  type PlotPoint,
  type PlotRange,
} from './plot-expression.ts'
import { sanitizeSvg } from './svg-sanitizer.ts'
import { idSchema } from './validate-map.ts'
import type { VisualBlockToken, VisualFenceKind } from './visual-fence.ts'

export const SERIES_COLOR_VARS = [
  'var(--atlas-series-1)',
  'var(--atlas-series-2)',
  'var(--atlas-series-3)',
  'var(--atlas-series-4)',
  'var(--atlas-series-5)',
  'var(--atlas-series-6)',
] as const

export const VISUAL_LINE_DASHES = [undefined, '5 3', '2 2.5'] as const

const PLOT_KIND_ALIASES: Record<string, string> = {
  fn: 'function',
  func: 'function',
  curve: 'function',
  math: 'function',
  equation: 'function',
  column: 'bar',
  columns: 'bar',
  bars: 'bar',
  histogram: 'bar',
  lines: 'line',
  areas: 'area',
  points: 'scatter',
  xy: 'scatter',
  ring: 'donut',
  doughnut: 'donut',
  pies: 'pie',
}

const shortText = z.string().max(120).refine(value => !!value.trim() && !/[\p{Cc}\u2028\u2029]/u.test(value))
const range = z.tuple([z.number(), z.number()]).refine(([lo, hi]) => lo < hi)
const base = { version: z.literal(1), id: idSchema, title: shortText.optional() }

const functionSchema = z.strictObject({
  ...base,
  kind: z.literal('function'),
  xRange: range.optional(),
  yRange: range.optional(),
  series: z.array(z.strictObject({ expression: z.string().min(1).max(256), label: shortText.optional() })).min(1).max(3),
})
const statisticsSchema = z.strictObject({
  ...base,
  kind: z.enum(['bar', 'line', 'area']),
  categories: z.array(shortText).min(1).max(100).optional(),
  series: z.array(z.strictObject({
    label: shortText,
    values: z.array(z.number().nullable()).min(1).max(100),
    unit: shortText.optional(),
  })).min(1).max(3),
})
const scatterSchema = z.strictObject({
  ...base,
  kind: z.literal('scatter'),
  xLabel: shortText.optional(),
  yLabel: shortText.optional(),
  xRange: range.optional(),
  yRange: range.optional(),
  series: z.array(z.strictObject({
    label: shortText,
    unit: shortText.optional(),
    points: z.array(z.tuple([z.number(), z.number()])).min(1).max(200),
  })).min(1).max(3),
})
const pieSchema = z.strictObject({
  ...base,
  kind: z.enum(['pie', 'donut']),
  unit: shortText.optional(),
  items: z.array(z.strictObject({
    label: shortText,
    value: z.number().min(0),
  })).min(1).max(12),
})

export type FunctionPlot = Omit<z.infer<typeof functionSchema>, 'xRange' | 'yRange'> & {
  xRange: PlotRange
  yRange: PlotRange
}
export type StatisticsPlot = Omit<z.infer<typeof statisticsSchema>, 'categories' | 'kind'> & {
  kind: 'bar' | 'line' | 'area'
  categories: string[]
}
export type ScatterPlot = z.infer<typeof scatterSchema>
type PiePlotBase = Omit<z.infer<typeof pieSchema>, 'kind'>
export type PiePlot = (PiePlotBase & { kind: 'pie' }) | (PiePlotBase & { kind: 'donut' })
export type PlotData = FunctionPlot | StatisticsPlot | ScatterPlot | PiePlot
export type VisualKind = PlotData['kind'] | 'svg'

export interface VisualDiagnostic {
  code: string
  message: string
  line?: number
}

export interface VisualLegendItem {
  label: string
  colorVar: string
  symbol: string
  formulaTex?: string
  formulaSource?: string
}

export interface VisualDataTable {
  headers: string[]
  rows: string[][]
}

export interface SafeThemedSvgArtifact {
  id: string
  kind: VisualKind
  title: string
  canonicalContent: string
  plainText: string
  svg: string
  plot?: PlotData
  expressions?: Expression[]
  legend?: VisualLegendItem[]
  rangeText?: string
  table?: VisualDataTable
  hasDrawableData?: boolean
  diagnostics?: VisualDiagnostic[]
}

export type NoteVisualToken = {
  type: 'notePlot'
  visualKind: VisualFenceKind
  raw: string
  source: string
  start: number
  end: number
  startLine?: number
  endLine?: number
  id?: string
  artifact?: SafeThemedSvgArtifact
  data?: PlotData
  expressions?: Expression[]
  error?: string
  diagnostics?: VisualDiagnostic[]
}

export type PlotToken = NoteVisualToken

export const plotKindTitle: Record<PlotData['kind'], string> = {
  function: '函数图',
  bar: '柱状图',
  line: '折线图',
  area: '面积图',
  scatter: '散点图',
  pie: '饼图',
  donut: '环形图',
}

export interface PlotNormalizeResult {
  value: Record<string, unknown>
  migrated: boolean
  reasons: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableHash32(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function stripTrailingCommas(json: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < json.length; i++) {
    const ch = json[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < json.length && /\s/.test(json[j])) j++
      if (json[j] === '}' || json[j] === ']') continue
    }
    out += ch
  }
  return out
}

function sanitizeId(raw: unknown, seed: string): { id: string; changed: boolean } {
  if (typeof raw === 'string' && idSchema.safeParse(raw).success) return { id: raw, changed: false }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
    if (cleaned && idSchema.safeParse(cleaned).success) return { id: cleaned, changed: true }
  }
  return { id: `plot-${stableHash32(seed)}`, changed: true }
}

/**
 * 将历史或非严格写法的 dsh-plot JSON 对象归一化为当前 version: 1 规范形态。
 * 无法解析为 JSON 对象时返回 undefined，由上层按原错误回退处理。
 */
export function normalizeLegacyPlotJson(rawJson: string): PlotNormalizeResult | undefined {
  let parsed: unknown
  let migrated = false
  const reasons: string[] = []
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    const stripped = stripTrailingCommas(rawJson)
    if (stripped === rawJson) return undefined
    try {
      parsed = JSON.parse(stripped)
      migrated = true
      reasons.push('清理非标准 JSON 尾随逗号')
    } catch {
      return undefined
    }
  }
  if (!isRecord(parsed)) return undefined

  const src = { ...parsed }
  const out: Record<string, unknown> = {}

  if (src.version === 1) {
    out.version = 1
  } else if (src.version === undefined || src.version === '1' || src.version === '1.0') {
    out.version = 1
    migrated = true
    reasons.push('补齐 version: 1')
  } else {
    return { value: src, migrated: false, reasons: [] }
  }

  const idRes = sanitizeId(src.id, rawJson)
  out.id = idRes.id
  if (idRes.changed) {
    migrated = true
    reasons.push('规范化图块 ID')
  }

  if (typeof src.title === 'string') out.title = src.title
  else if (typeof src.name === 'string') {
    out.title = src.name
    migrated = true
    reasons.push('将顶层 name 转为 title')
  }

  let kind = typeof src.kind === 'string' ? src.kind : typeof src.type === 'string' ? src.type : undefined
  if (typeof src.kind !== 'string' && typeof src.type === 'string') {
    migrated = true
    reasons.push('将 type 转为 kind')
  }
  if (typeof kind === 'string') {
    const lower = kind.trim().toLowerCase()
    if (Object.hasOwn(PLOT_KIND_ALIASES, lower)) {
      kind = PLOT_KIND_ALIASES[lower]
      migrated = true
      reasons.push(`将图型别名转为 ${kind}`)
    } else if (lower !== kind) {
      kind = lower
      migrated = true
      reasons.push(`规范化图型大小写为 ${kind}`)
    }
  }
  if (!kind) {
    if (typeof src.expression === 'string' || typeof src.expr === 'string' || typeof src.formula === 'string') {
      kind = 'function'
      migrated = true
      reasons.push('按表达式字段推断 kind: function')
    } else if (Array.isArray(src.items)) {
      kind = 'pie'
      migrated = true
      reasons.push('按 items 字段推断 kind: pie')
    }
  }
  if (kind !== undefined) out.kind = kind

  if (kind === 'function') {
    const xRange = src.xRange ?? src.xDomain ?? src.domain
    const yRange = src.yRange ?? src.yDomain
    if (src.xRange === undefined && xRange !== undefined) { migrated = true; reasons.push('转换 xRange 别名') }
    if (src.yRange === undefined && yRange !== undefined) { migrated = true; reasons.push('转换 yRange 别名') }
    if (xRange !== undefined) out.xRange = xRange
    if (yRange !== undefined) out.yRange = yRange

    let rawSeries = src.series
    const singleExpr = src.expression ?? src.expr ?? src.formula ?? src.fn
    if (!Array.isArray(rawSeries) && typeof singleExpr === 'string') {
      rawSeries = [{ expression: singleExpr, ...(typeof src.label === 'string' ? { label: src.label } : {}) }]
      migrated = true
      reasons.push('将顶层函数式封装进 series')
    }
    if (Array.isArray(rawSeries)) {
      out.series = rawSeries.map(item => {
        if (typeof item === 'string') {
          migrated = true
          reasons.push('将字符串系列封装为对象')
          return { expression: item }
        }
        if (!isRecord(item)) return item
        const next: Record<string, unknown> = {}
        const expr = item.expression ?? item.expr ?? item.formula ?? item.fn
        if (item.expression === undefined && expr !== undefined) { migrated = true; reasons.push('转换 expression 别名') }
        if (expr !== undefined) next.expression = expr
        const label = item.label ?? item.name
        if (item.label === undefined && label !== undefined) { migrated = true; reasons.push('转换 series.label 别名') }
        if (label !== undefined) next.label = label
        return next
      })
    }
  } else if (kind === 'bar' || kind === 'line' || kind === 'area') {
    const categories = src.categories ?? src.labels ?? src.x
    if (src.categories === undefined && categories !== undefined) { migrated = true; reasons.push('转换 categories 别名') }
    if (categories !== undefined) out.categories = categories

    let rawSeries = src.series
    const singleValues = src.values ?? src.data
    if (!Array.isArray(rawSeries) && Array.isArray(singleValues)) {
      rawSeries = [{
        label: typeof src.label === 'string' ? src.label : typeof out.title === 'string' ? out.title : '数值',
        values: singleValues,
        ...(typeof src.unit === 'string' ? { unit: src.unit } : {}),
      }]
      migrated = true
      reasons.push('将顶层数组封装进 series')
    }
    if (Array.isArray(rawSeries)) {
      out.series = rawSeries.map(item => {
        if (!isRecord(item)) return item
        const next: Record<string, unknown> = {}
        const label = item.label ?? item.name
        if (item.label === undefined && label !== undefined) { migrated = true; reasons.push('转换 series.label 别名') }
        if (label !== undefined) next.label = label
        const values = item.values ?? item.data
        if (item.values === undefined && values !== undefined) { migrated = true; reasons.push('转换 series.values 别名') }
        if (values !== undefined) next.values = values
        if (item.unit !== undefined) next.unit = item.unit
        return next
      })
    }
  } else if (kind === 'scatter') {
    if (src.xLabel !== undefined) out.xLabel = src.xLabel
    if (src.yLabel !== undefined) out.yLabel = src.yLabel
    if (src.xRange !== undefined) out.xRange = src.xRange
    if (src.yRange !== undefined) out.yRange = src.yRange
    let rawSeries = src.series
    if (!Array.isArray(rawSeries) && Array.isArray(src.points ?? src.data)) {
      rawSeries = [{
        label: typeof src.label === 'string' ? src.label : typeof out.title === 'string' ? out.title : '样本',
        points: src.points ?? src.data,
        ...(typeof src.unit === 'string' ? { unit: src.unit } : {}),
      }]
      migrated = true
      reasons.push('将顶层点集封装进 series')
    }
    if (Array.isArray(rawSeries)) {
      out.series = rawSeries.map(item => {
        if (!isRecord(item)) return item
        const next: Record<string, unknown> = {}
        const label = item.label ?? item.name
        if (item.label === undefined && label !== undefined) { migrated = true; reasons.push('转换 series.label 别名') }
        if (label !== undefined) next.label = label
        if (item.unit !== undefined) next.unit = item.unit
        const rawPoints = item.points ?? item.data
        if (item.points === undefined && rawPoints !== undefined) { migrated = true; reasons.push('转换 series.points 别名') }
        if (Array.isArray(rawPoints)) {
          next.points = rawPoints.map(pt => {
            if (isRecord(pt) && typeof pt.x === 'number' && typeof pt.y === 'number') {
              migrated = true
              reasons.push('将对象坐标 {x,y} 转为数组 [x,y]')
              return [pt.x, pt.y]
            }
            return pt
          })
        }
        return next
      })
    }
  } else if (kind === 'pie' || kind === 'donut') {
    if (src.unit !== undefined) out.unit = src.unit
    const rawItems = src.items ?? src.data ?? src.slices ?? src.series
    if (src.items === undefined && rawItems !== undefined) { migrated = true; reasons.push('转换 items 别名') }
    if (Array.isArray(rawItems)) {
      out.items = rawItems.map(item => {
        if (!isRecord(item)) return item
        const next: Record<string, unknown> = {}
        const label = item.label ?? item.name
        if (item.label === undefined && label !== undefined) { migrated = true; reasons.push('转换 item.label 别名') }
        if (label !== undefined) next.label = label
        const value = item.value ?? item.y ?? item.count
        if (item.value === undefined && value !== undefined) { migrated = true; reasons.push('转换 item.value 别名') }
        if (value !== undefined) next.value = value
        return next
      })
    }
  } else {
    return { value: src, migrated: false, reasons: [] }
  }

  if (!migrated) return { value: src, migrated: false, reasons: [] }
  return { value: out, migrated: true, reasons: [...new Set(reasons)] }
}

const parseSizeLimit = 128 * 1024

export function parsePlotData(json: string): Pick<NoteVisualToken, 'data' | 'expressions' | 'error' | 'id'> {
  if (json.length > parseSizeLimit || new TextEncoder().encode(json).length > parseSizeLimit)
    return { error: '图块 JSON 超过 128 KiB' }
  const normalized = normalizeLegacyPlotJson(json)
  if (!normalized) return { error: '图块 JSON 无法读取' }
  const value: unknown = normalized.value
  const fields = value as { version?: unknown; kind?: unknown; id?: unknown } | null
  const id = idSchema.safeParse(fields?.id).data
  if (fields?.version !== 1) return { id, error: '图块缺少版本或版本不受支持' }
  if (fields.kind === 'svg') {
    return { id, error: '通用矢量图请使用独立 ```dsh-svg id="..." title="..." 围栏，勿放入 dsh-plot JSON' }
  }
  if (fields.kind === 'function') {
    const result = functionSchema.safeParse(value)
    if (!result.success) return { id, error: '函数图字段、系列或范围无效' }
    const data: FunctionPlot = {
      ...result.data,
      xRange: result.data.xRange ?? [-5, 5],
      yRange: result.data.yRange ?? [-5, 5],
    }
    try { return { id, data, expressions: data.series.map(item => parsePlotExpression(item.expression)) } }
    catch (error) { return { id, error: (error as Error).message } }
  }
  if (fields.kind === 'scatter') {
    const result = scatterSchema.safeParse(value)
    if (!result.success) return { id, error: '散点图字段、点集或范围无效' }
    return { id, data: result.data }
  }
  if (fields.kind === 'pie' || fields.kind === 'donut') {
    const result = pieSchema.safeParse(value)
    if (!result.success) return { id, error: '饼图/环形图字段或数值无效' }
    if (!result.data.items.some(item => item.value > 0))
      return { id, error: '饼图/环形图至少须有一项大于 0 的数值' }
    return { id, data: result.data as PiePlot }
  }
  const result = statisticsSchema.safeParse(value)
  if (!result.success) return { id, error: '统计图字段或类型无效' }
  const { series, categories, kind } = result.data
  const size = series[0].values.length
  if ((kind === 'bar' && !categories) || (categories && categories.length !== size)
    || series.some(item => item.values.length !== size))
    return { id, error: '统计图须提供等长的数据与类目；柱状图必须提供类目' }
  return { id, data: { ...result.data, categories: categories ?? Array.from({ length: size }, (_, i) => String(i + 1)) } }
}

export function formatPlotNumber(value: number): string {
  if (Object.is(value, -0) || value === 0) return '0'
  const abs = Math.abs(value)
  if (abs >= 1e5 || (abs > 0 && abs < 1e-2)) return value.toExponential(1)
  return String(Number(value.toPrecision(4)))
}

export function nicePlotRange(lo: number, hi: number, includeZero = false): PlotRange {
  let min = includeZero ? Math.min(0, lo) : lo
  let max = includeZero ? Math.max(0, hi) : hi
  if (min === max) {
    if (min > 0) min = 0
    else if (max < 0) max = 0
    else return [0, 1]
  }
  const span = max - min
  const pad = span * 0.08
  if (!includeZero || min < 0) min -= pad
  if (!includeZero || max > 0) max += pad
  const rawStep = (max - min) / 4
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(rawStep, 1e-12)))
  const norm = rawStep / magnitude
  const niceStep = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * magnitude
  const niceMin = Math.floor(min / niceStep) * niceStep
  const niceMax = Math.ceil(max / niceStep) * niceStep
  return niceMin < niceMax ? [niceMin, niceMax] : [min, max]
}

export function plotTicksFor(rangePair: PlotRange, steps = 4): number[] {
  return Array.from({ length: steps + 1 }, (_, i) => plotInterpolate(rangePair[0], rangePair[1], i / steps))
}

export function roundedBarPath(x: number, y: number, w: number, h: number, radius: number, roundTop: boolean): string {
  const r = Math.min(radius, w / 2, h)
  if (r <= 0.1) return `M${x},${y}h${w}v${h}h${-w}Z`
  if (roundTop) {
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
  }
  return `M${x},${y}H${x + w}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x + r}Q${x},${y + h} ${x},${y + h - r}Z`
}

export function arcSectorPath(cx: number, cy: number, outerR: number, innerR: number, startAngle: number, endAngle: number): string {
  const large = endAngle - startAngle > Math.PI ? 1 : 0
  const x1 = cx + outerR * Math.cos(startAngle)
  const y1 = cy + outerR * Math.sin(startAngle)
  const x2 = cx + outerR * Math.cos(endAngle)
  const y2 = cy + outerR * Math.sin(endAngle)
  if (innerR <= 0) {
    return `M${cx},${cy}L${x1.toFixed(2)},${y1.toFixed(2)}A${outerR},${outerR} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)}Z`
  }
  const ix1 = cx + innerR * Math.cos(endAngle)
  const iy1 = cy + innerR * Math.sin(endAngle)
  const ix2 = cx + innerR * Math.cos(startAngle)
  const iy2 = cy + innerR * Math.sin(startAngle)
  return `M${x1.toFixed(2)},${y1.toFixed(2)}A${outerR},${outerR} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)}L${ix1.toFixed(2)},${iy1.toFixed(2)}A${innerR},${innerR} 0 ${large} 0 ${ix2.toFixed(2)},${iy2.toFixed(2)}Z`
}

function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function markerMarkup(seriesIndex: number, cx: number, cy: number, r: number, color: string, fill: string): string {
  const kind = seriesIndex % 3
  if (kind === 1) {
    return `<rect x="${(cx - r).toFixed(2)}" y="${(cy - r).toFixed(2)}" width="${(r * 2).toFixed(2)}" height="${(r * 2).toFixed(2)}" rx="1" fill="${fill}" stroke="${color}" stroke-width="1.6"/>`
  }
  if (kind === 2) {
    const d = r * 1.25
    return `<polygon points="${cx.toFixed(2)},${(cy - d).toFixed(2)} ${(cx + d).toFixed(2)},${cy.toFixed(2)} ${cx.toFixed(2)},${(cy + d).toFixed(2)} ${(cx - d).toFixed(2)},${cy.toFixed(2)}" fill="${fill}" stroke="${color}" stroke-width="1.6"/>`
  }
  return `<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${r}" fill="${fill}" stroke="${color}" stroke-width="1.6"/>`
}

/**
 * 将 7 类数据图编译为使用统一语义 CSS 变量（`var(--atlas-*)`）且带独立命名空间 ID 的静态 SVG 字符串。
 */
export function compileDataPlotSvg(plot: PlotData, expressions: Expression[] = []): { svg: string; hasDrawableData: boolean } {
  const uid = `dshp-${stableHash32(plot.id + '\0' + canonicalJson(plot))}`
  const title = plot.title ?? plotKindTitle[plot.kind]

  if (plot.kind === 'function') {
    const W = 360, H = 216
    const pad = { top: 18, right: 20, bottom: 28, left: 44 }
    const pw = W - pad.left - pad.right
    const ph = H - pad.top - pad.bottom
    const sx = (x: number) => pad.left + plotFraction(x, ...plot.xRange) * pw
    const sy = (y: number) => pad.top + (1 - plotFraction(y, ...plot.yRange)) * ph
    const sampled = expressions.map(expr => samplePlot(expr, plot.xRange, plot.yRange))
    const hasDrawableData = sampled.some(pieces => pieces.length > 0)
    const xTicks = plotTicksFor(plot.xRange, 4)
    const yTicks = plotTicksFor(plot.yRange, 4)
    const zeroX = plot.xRange[0] <= 0 && plot.xRange[1] >= 0 ? sx(0) : pad.left
    const zeroY = plot.yRange[0] <= 0 && plot.yRange[1] >= 0 ? sy(0) : pad.top + ph

    const parts: string[] = [
      `<defs><clipPath id="${uid}-clip"><rect x="${pad.left}" y="${pad.top}" width="${pw}" height="${ph}"/></clipPath></defs>`,
    ]
    yTicks.forEach((val, i) => {
      const y = sy(val)
      parts.push(`<line x1="${pad.left}" y1="${y.toFixed(2)}" x2="${pad.left + pw}" y2="${y.toFixed(2)}" stroke="var(--atlas-grid)" stroke-width="1"${i === 0 ? '' : ' stroke-dasharray="2.5 3"'}/>`)
      parts.push(`<text x="${pad.left - 7}" y="${(y + 3.5).toFixed(2)}" text-anchor="end" font-size="9.5" fill="var(--atlas-muted)" class="note-plot-tick">${esc(formatPlotNumber(val))}</text>`)
    })
    xTicks.forEach((val, i) => {
      const x = sx(val)
      parts.push(`<line x1="${x.toFixed(2)}" y1="${pad.top}" x2="${x.toFixed(2)}" y2="${pad.top + ph}" stroke="var(--atlas-grid)" stroke-width="1"${i === 0 ? '' : ' stroke-dasharray="2.5 3"'}/>`)
      parts.push(`<text x="${x.toFixed(2)}" y="${pad.top + ph + 15}" text-anchor="middle" font-size="9.5" fill="var(--atlas-muted)" class="note-plot-tick">${esc(formatPlotNumber(val))}</text>`)
    })
    parts.push(`<line x1="${pad.left}" y1="${zeroY.toFixed(2)}" x2="${pad.left + pw + 6}" y2="${zeroY.toFixed(2)}" stroke="var(--atlas-subtle)" stroke-width="1.25"/>`)
    parts.push(`<line x1="${zeroX.toFixed(2)}" y1="${pad.top - 5}" x2="${zeroX.toFixed(2)}" y2="${pad.top + ph}" stroke="var(--atlas-subtle)" stroke-width="1.25"/>`)
    parts.push(`<text x="${pad.left + pw + 11}" y="${(zeroY + 3.5).toFixed(2)}" text-anchor="middle" font-size="10" font-style="italic" fill="var(--atlas-muted)">x</text>`)
    parts.push(`<text x="${zeroX.toFixed(2)}" y="${pad.top - 9}" text-anchor="middle" font-size="10" font-style="italic" fill="var(--atlas-muted)">y</text>`)
    parts.push(`<g clip-path="url(#${uid}-clip)">`)
    sampled.forEach((pieces, index) => {
      const color = SERIES_COLOR_VARS[index % SERIES_COLOR_VARS.length]
      const dash = VISUAL_LINE_DASHES[index % VISUAL_LINE_DASHES.length]
      const pathParts: string[] = []
      const isolated: PlotPoint[] = []
      for (const piece of pieces) {
        if (piece.length === 1) isolated.push(piece[0])
        else if (piece.length >= 2) {
          pathParts.push(piece.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${sx(px).toFixed(2)},${sy(py).toFixed(2)}`).join(''))
        }
      }
      if (pathParts.length > 0) {
        parts.push(`<path d="${pathParts.join(' ')}" fill="none" stroke="${color}" stroke-width="2.2"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-linecap="round" stroke-linejoin="round"/>`)
      }
      for (const [px, py] of isolated.slice(0, 80)) {
        parts.push(`<circle cx="${sx(px).toFixed(2)}" cy="${sy(py).toFixed(2)}" r="2.6" fill="${color}"/>`)
      }
    })
    parts.push('</g>')
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" class="note-plot-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${parts.join('')}</svg>`,
      hasDrawableData,
    }
  }

  if (plot.kind === 'scatter') {
    const W = 360, H = 220
    const pad = { top: 14, right: 16, bottom: 32, left: 46 }
    const pw = W - pad.left - pad.right
    const ph = H - pad.top - pad.bottom
    const allPoints = plot.series.flatMap(s => s.points)
    const xRange = plot.xRange ?? (allPoints.length ? nicePlotRange(Math.min(...allPoints.map(p => p[0])), Math.max(...allPoints.map(p => p[0])), false) : [0, 1] as const)
    const yRange = plot.yRange ?? (allPoints.length ? nicePlotRange(Math.min(...allPoints.map(p => p[1])), Math.max(...allPoints.map(p => p[1])), false) : [0, 1] as const)
    const sx = (x: number) => pad.left + plotFraction(x, ...xRange) * pw
    const sy = (y: number) => pad.top + (1 - plotFraction(y, ...yRange)) * ph
    const parts: string[] = [
      `<defs><clipPath id="${uid}-clip"><rect x="${pad.left - 6}" y="${pad.top - 6}" width="${pw + 12}" height="${ph + 12}"/></clipPath></defs>`,
    ]
    plotTicksFor(yRange, 4).forEach((val, i) => {
      const y = sy(val)
      parts.push(`<line x1="${pad.left}" y1="${y.toFixed(2)}" x2="${pad.left + pw}" y2="${y.toFixed(2)}" stroke="var(--atlas-grid)" stroke-width="1"${i === 0 ? '' : ' stroke-dasharray="2.5 3"'}/>`)
      parts.push(`<text x="${pad.left - 7}" y="${(y + 3.5).toFixed(2)}" text-anchor="end" font-size="9.5" fill="var(--atlas-muted)" class="note-plot-tick">${esc(formatPlotNumber(val))}</text>`)
    })
    plotTicksFor(xRange, 4).forEach((val, i) => {
      const x = sx(val)
      parts.push(`<line x1="${x.toFixed(2)}" y1="${pad.top}" x2="${x.toFixed(2)}" y2="${pad.top + ph}" stroke="var(--atlas-grid)" stroke-width="1"${i === 0 ? '' : ' stroke-dasharray="2.5 3"'}/>`)
      parts.push(`<text x="${x.toFixed(2)}" y="${pad.top + ph + 15}" text-anchor="middle" font-size="9.5" fill="var(--atlas-muted)" class="note-plot-tick">${esc(formatPlotNumber(val))}</text>`)
    })
    parts.push(`<line x1="${pad.left}" y1="${pad.top + ph}" x2="${pad.left + pw}" y2="${pad.top + ph}" stroke="var(--atlas-subtle)" stroke-width="1.2"/>`)
    parts.push(`<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ph}" stroke="var(--atlas-subtle)" stroke-width="1.2"/>`)
    if (plot.xLabel) parts.push(`<text x="${pad.left + pw / 2}" y="${H - 3}" text-anchor="middle" font-size="9.5" fill="var(--atlas-muted)">${esc(plot.xLabel)}</text>`)
    if (plot.yLabel) parts.push(`<text x="11" y="${pad.top + ph / 2}" text-anchor="middle" font-size="9.5" fill="var(--atlas-muted)" transform="rotate(-90 11 ${pad.top + ph / 2})">${esc(plot.yLabel)}</text>`)
    parts.push(`<g clip-path="url(#${uid}-clip)">`)
    plot.series.forEach((s, si) => {
      const color = SERIES_COLOR_VARS[si % SERIES_COLOR_VARS.length]
      for (const [px, py] of s.points) {
        parts.push(markerMarkup(si, sx(px), sy(py), 3.2, color, color))
      }
    })
    parts.push('</g>')
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" class="note-plot-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${parts.join('')}</svg>`,
      hasDrawableData: allPoints.length > 0,
    }
  }

  if (plot.kind === 'pie' || plot.kind === 'donut') {
    const W = 320, H = 188, cx = W / 2, cy = H / 2, outerR = 72
    const innerR = plot.kind === 'donut' ? 42 : 0
    const total = plot.items.reduce((sum, item) => sum + item.value, 0)
    const nonZeroCount = plot.items.filter(item => item.value > 0).length
    let angle = -Math.PI / 2
    const parts: string[] = []
    plot.items.forEach((item, index) => {
      const share = total > 0 ? item.value / total : 0
      const start = angle
      const end = angle + share * Math.PI * 2
      angle = end
      if (item.value <= 0) return
      const color = SERIES_COLOR_VARS[index % SERIES_COLOR_VARS.length]
      if (nonZeroCount === 1) {
        parts.push(`<circle cx="${cx}" cy="${cy}" r="${outerR}" fill="${color}"/>`)
        if (innerR > 0) parts.push(`<circle cx="${cx}" cy="${cy}" r="${innerR}" fill="var(--atlas-surface)"/>`)
      } else {
        parts.push(`<path d="${arcSectorPath(cx, cy, outerR, innerR, start, end)}" fill="${color}" stroke="var(--atlas-surface)" stroke-width="1.6" opacity="0.94"/>`)
      }
    })
    if (plot.kind === 'donut') {
      parts.push(`<text x="${cx}" y="${cy - 3}" text-anchor="middle" font-size="14" font-weight="700" fill="var(--atlas-subtle)" class="note-plot-donut-main">${esc(formatPlotNumber(total))}</text>`)
      parts.push(`<text x="${cx}" y="${cy + 13}" text-anchor="middle" font-size="9.5" fill="var(--atlas-muted)">${esc(plot.unit ? `总计 (${plot.unit})` : '总计')}</text>`)
    }
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" class="note-plot-svg note-plot-svg-pie" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${parts.join('')}</svg>`,
      hasDrawableData: total > 0,
    }
  }

  // bar / line / area
  const W = 360, H = 216
  const pad = { top: 14, right: 16, bottom: 30, left: 44 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom
  const values = plot.series.flatMap(item => item.values).filter((v): v is number => v !== null)
  const yRange: PlotRange = values.length
    ? nicePlotRange(Math.min(...values), Math.max(...values), plot.kind === 'bar' || plot.kind === 'area')
    : [0, 1]
  const count = plot.categories.length
  const slotW = pw / Math.max(1, count)
  const sx = (index: number) => pad.left + (index + 0.5) * slotW
  const sy = (value: number) => pad.top + (1 - plotFraction(value, ...yRange)) * ph
  const baseValue = yRange[0] <= 0 && yRange[1] >= 0 ? 0 : yRange[0]
  const baseY = sy(baseValue)
  const labelStep = Math.max(1, Math.ceil(count / 6))

  const defs = plot.series.map((_, si) => {
    const color = SERIES_COLOR_VARS[si % SERIES_COLOR_VARS.length]
    const topOp = plot.kind === 'bar' ? 0.92 : 0.3
    const botOp = plot.kind === 'bar' ? 0.68 : 0.03
    return `<linearGradient id="${uid}-grad-${si}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="${topOp}"/><stop offset="100%" stop-color="${color}" stop-opacity="${botOp}"/></linearGradient>`
  })
  const parts: string[] = [`<defs>${defs.join('')}</defs>`]
  plotTicksFor(yRange, 4).forEach((val, i) => {
    const y = sy(val)
    parts.push(`<line x1="${pad.left}" y1="${y.toFixed(2)}" x2="${pad.left + pw}" y2="${y.toFixed(2)}" stroke="var(--atlas-grid)" stroke-width="1"${i === 0 ? '' : ' stroke-dasharray="2.5 3"'}/>`)
    parts.push(`<text x="${pad.left - 7}" y="${(y + 3.5).toFixed(2)}" text-anchor="end" font-size="9.5" fill="var(--atlas-muted)" class="note-plot-tick">${esc(formatPlotNumber(val))}</text>`)
  })
  parts.push(`<line x1="${pad.left}" y1="${baseY.toFixed(2)}" x2="${pad.left + pw}" y2="${baseY.toFixed(2)}" stroke="var(--atlas-subtle)" stroke-width="1.2"/>`)
  parts.push(`<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ph}" stroke="var(--atlas-subtle)" stroke-width="1.1" opacity="0.65"/>`)

  if (plot.kind === 'bar') {
    plot.series.forEach((item, si) => {
      const color = SERIES_COLOR_VARS[si % SERIES_COLOR_VARS.length]
      const groupSpan = Math.min(slotW * 0.72, 64)
      const barW = Math.max(4, (groupSpan - (plot.series.length - 1) * 3) / plot.series.length)
      const offset = -groupSpan / 2 + si * (barW + 3)
      item.values.forEach((val, i) => {
        if (val === null) return
        const cx = sx(i) + offset
        const yVal = sy(val)
        const top = Math.min(yVal, baseY)
        const h = Math.abs(yVal - baseY)
        if (h < 0.8) {
          parts.push(`<line x1="${cx.toFixed(2)}" y1="${baseY.toFixed(2)}" x2="${(cx + barW).toFixed(2)}" y2="${baseY.toFixed(2)}" stroke="${color}" stroke-width="2"/>`)
        } else {
          parts.push(`<path d="${roundedBarPath(cx, top, barW, h, 3.5, val >= baseValue)}" fill="url(#${uid}-grad-${si})" stroke="${color}" stroke-width="0.6"/>`)
        }
      })
    })
  } else {
    plot.series.forEach((item, si) => {
      const color = SERIES_COLOR_VARS[si % SERIES_COLOR_VARS.length]
      const dash = VISUAL_LINE_DASHES[si % VISUAL_LINE_DASHES.length]
      const segments: Array<Array<{ x: number; y: number }>> = [[]]
      item.values.forEach((val, i) => {
        if (val === null) {
          if (segments.at(-1)?.length) segments.push([])
          return
        }
        segments.at(-1)!.push({ x: sx(i), y: sy(val) })
      })
      if (plot.kind === 'area') {
        for (const seg of segments) {
          if (seg.length < 2) continue
          const topPath = seg.map((p, j) => `${j === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('')
          const areaPath = `${topPath}L${seg.at(-1)!.x.toFixed(2)},${baseY.toFixed(2)}L${seg[0].x.toFixed(2)},${baseY.toFixed(2)}Z`
          parts.push(`<path d="${areaPath}" fill="url(#${uid}-grad-${si})"/>`)
        }
      }
      for (const seg of segments) {
        if (seg.length < 2) continue
        const d = seg.map((p, j) => `${j === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('')
        parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="2.2"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-linecap="round" stroke-linejoin="round"/>`)
      }
      if (count <= 24) {
        for (const pt of segments.flat()) {
          parts.push(markerMarkup(si, pt.x, pt.y, 2.6, color, 'var(--atlas-surface)'))
        }
      }
    })
  }
  plot.categories.forEach((cat, i) => {
    if (i % labelStep !== 0 && i !== count - 1) return
    if (i === count - 1 && i > 0 && i % labelStep !== 0 && count - 1 - Math.floor((count - 1) / labelStep) * labelStep < labelStep * 0.45) return
    const text = cat.length > 9 ? cat.slice(0, 8) + '…' : cat
    parts.push(`<text x="${sx(i).toFixed(2)}" y="${pad.top + ph + 16}" text-anchor="middle" font-size="9.5" fill="var(--atlas-muted)">${esc(text)}</text>`)
  })
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" class="note-plot-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${parts.join('')}</svg>`,
    hasDrawableData: values.length > 0,
  }
}

export function plotText(plot: PlotData): string {
  const title = plot.title ?? plotKindTitle[plot.kind]
  if (plot.kind === 'function') return [
    title, `x ∈ [${plot.xRange.join(', ')}]，y ∈ [${plot.yRange.join(', ')}]`,
    ...plot.series.map(item => (item.label ? item.label + '：' : '') + 'y = ' + item.expression),
  ].join('\n')
  if (plot.kind === 'scatter') return [
    title,
    ...plot.series.map(item => {
      const label = item.label + (item.unit ? `（${item.unit}）` : '')
      return label + '：' + item.points.map(([x, y]) => `(${x}, ${y})`).join('、')
    }),
  ].join('\n')
  if (plot.kind === 'pie' || plot.kind === 'donut') {
    const total = plot.items.reduce((sum, item) => sum + item.value, 0)
    const unit = plot.unit ? `（${plot.unit}）` : ''
    return [
      title + unit,
      ...plot.items.map(item => {
        const pct = total > 0 ? ((item.value / total) * 100).toFixed(1) : '0.0'
        return `${item.label}：${item.value}${plot.unit ? ' ' + plot.unit : ''}（${pct}%）`
      }),
    ].join('\n')
  }
  return [
    title,
    ...plot.series.map(item => {
      const label = item.label + (item.unit ? `（${item.unit}）` : '')
      return label + '：' + item.values.map((value, i) => `${plot.categories[i]}=${value ?? '缺值'}`).join('、')
    }),
  ].join('\n')
}

function buildDataPlotArtifact(data: PlotData, expressions?: Expression[]): SafeThemedSvgArtifact {
  const title = data.title ?? plotKindTitle[data.kind]
  const compiled = compileDataPlotSvg(data, expressions)

  let legend: VisualLegendItem[] = []
  let table: VisualDataTable | undefined
  let rangeText: string | undefined

  if (data.kind === 'function') {
    legend = data.series.map((item, i) => {
      const expr = expressions?.[i]
      return {
        label: item.label ?? '',
        colorVar: SERIES_COLOR_VARS[i % SERIES_COLOR_VARS.length],
        symbol: ['━', '┄', '┅'][i % 3],
        formulaTex: expr ? 'y=' + plotExpressionTex(expr) : undefined,
        formulaSource: 'y = ' + item.expression,
      }
    })
    rangeText = `x ∈ [${data.xRange.join(', ')}]，y ∈ [${data.yRange.join(', ')}]`
  } else if (data.kind === 'pie' || data.kind === 'donut') {
    const total = data.items.reduce((sum, item) => sum + item.value, 0)
    legend = data.items.map((item, i) => {
      const pct = total > 0 ? ((item.value / total) * 100).toFixed(1) : '0.0'
      return {
        label: `${item.label} ${pct}%`,
        colorVar: SERIES_COLOR_VARS[i % SERIES_COLOR_VARS.length],
        symbol: '●',
      }
    })
    table = {
      headers: ['类目', `数值${data.unit ? `（${data.unit}）` : ''}`, '占比'],
      rows: data.items.map(item => [
        item.label,
        formatPlotNumber(item.value),
        `${total > 0 ? ((item.value / total) * 100).toFixed(1) : '0.0'}%`,
      ]),
    }
  } else if (data.kind === 'scatter') {
    legend = data.series.map((item, i) => ({
      label: `${item.label}${item.unit ? `（${item.unit}）` : ''}`,
      colorVar: SERIES_COLOR_VARS[i % SERIES_COLOR_VARS.length],
      symbol: ['●', '■', '◆'][i % 3],
    }))
    table = {
      headers: ['系列', data.xLabel ?? 'X', data.yLabel ?? 'Y'],
      rows: data.series.flatMap(item =>
        item.points.map(([x, y]) => [
          item.label,
          formatPlotNumber(x),
          `${formatPlotNumber(y)}${item.unit ? ` ${item.unit}` : ''}`,
        ]),
      ),
    }
  } else {
    legend = data.series.map((item, i) => ({
      label: `${item.label}${item.unit ? `（${item.unit}）` : ''}`,
      colorVar: SERIES_COLOR_VARS[i % SERIES_COLOR_VARS.length],
      symbol: ['●', '■', '◆'][i % 3],
    }))
    table = {
      headers: ['类目', ...data.series.map(item => `${item.label}${item.unit ? `（${item.unit}）` : ''}`)],
      rows: data.categories.map((cat, idx) => [
        cat,
        ...data.series.map(item => (item.values[idx] === null ? '缺值' : String(item.values[idx]))),
      ]),
    }
  }

  return {
    id: data.id,
    kind: data.kind,
    title,
    canonicalContent: canonicalJson(data),
    plainText: plotText(data),
    svg: compiled.svg,
    plot: data,
    expressions,
    legend,
    rangeText,
    table,
    hasDrawableData: compiled.hasDrawableData,
  }
}

/**
 * 统一视觉块编译器：将 `VisualBlockToken`（`dsh-plot` 或 `dsh-svg`）编译为安全主题化 `SafeThemedSvgArtifact` 或结构化错误诊断。
 */
export function compileVisualBlock(
  fence: VisualBlockToken,
): Pick<NoteVisualToken, 'id' | 'artifact' | 'data' | 'expressions' | 'error' | 'diagnostics'> {
  if (!fence.closed) {
    return {
      id: fence.id,
      error: '图块缺少结束围栏',
      diagnostics: [{ code: 'unclosed_fence', message: '图块缺少结束围栏', line: fence.startLine }],
    }
  }

  if (fence.kind === 'plot') {
    const parsed = parsePlotData(fence.body)
    if (!parsed.data) {
      const error = parsed.error ?? '图块无法读取'
      return {
        id: parsed.id,
        error,
        diagnostics: [{ code: 'invalid_plot', message: error, line: fence.startLine }],
      }
    }
    const artifact = buildDataPlotArtifact(parsed.data, parsed.expressions)
    return {
      id: artifact.id,
      artifact,
      data: parsed.data,
      expressions: parsed.expressions,
    }
  }

  // Declarative SVG adapter (`dsh-svg`)
  if (fence.headerError) {
    return {
      id: fence.id,
      error: fence.headerError,
      diagnostics: [{ code: 'invalid_svg_header', message: fence.headerError, line: fence.startLine }],
    }
  }

  let resolvedId: string
  if (fence.id !== undefined) {
    const checkedId = idSchema.safeParse(fence.id)
    if (!checkedId.success) {
      const message = '图块 ID 无效，须为 1–64 位字母、数字、- 或 _'
      return {
        error: message,
        diagnostics: [{ code: 'invalid_id', message, line: fence.startLine }],
      }
    }
    resolvedId = checkedId.data
  } else {
    resolvedId = `svg-${stableHash32(fence.body.trim())}`
  }

  if (fence.title !== undefined && !shortText.safeParse(fence.title).success) {
    const message = '图块标题无效（不能为空、不能含控制字符且不超过 120 字符）'
    return {
      id: resolvedId,
      error: message,
      diagnostics: [{ code: 'invalid_title', message, line: fence.startLine }],
    }
  }

  const sanitized = sanitizeSvg(fence.body, { blockId: resolvedId, ariaLabel: fence.title })
  if (!sanitized.ok) {
    return {
      id: resolvedId,
      error: sanitized.error,
      diagnostics: sanitized.diagnostics.map(d => ({ ...d, line: fence.startLine })),
    }
  }

  const title = fence.title ?? sanitized.titleFromSvg ?? '矢量图'
  const extraLines = sanitized.plainText
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && line !== title)
  const plainText = [title, ...extraLines].join('\n')

  const artifact: SafeThemedSvgArtifact = {
    id: resolvedId,
    kind: 'svg',
    title,
    canonicalContent: sanitized.svg,
    plainText,
    svg: sanitized.svg,
    hasDrawableData: true,
  }
  return {
    id: resolvedId,
    artifact,
  }
}

export const isVisual = (token: { type: string }): token is NoteVisualToken => token.type === 'notePlot'
export const isPlot = isVisual
export const plotContent = (plot: PlotData) => canonicalJson(plot)
export const visualContent = (artifact: SafeThemedSvgArtifact) => artifact.canonicalContent
export const visualText = (artifact: SafeThemedSvgArtifact) => artifact.plainText
export const isValidNormalizedPlot = (json: string) => !parsePlotData(json).error
