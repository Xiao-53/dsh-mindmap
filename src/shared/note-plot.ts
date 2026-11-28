import { z } from 'zod'
import { canonicalJson } from './fingerprint.ts'
import { normalizeLegacyPlotJson } from './legacy-migrate.ts'
import { parsePlotExpression, type Expression, type PlotRange } from './plot-expression.ts'
import { idSchema } from './validate-map.ts'

const shortText = z.string().max(120).refine(value => !!value.trim() && !/[\p{Cc}\u2028\u2029]/u.test(value))
const range = z.tuple([z.number(), z.number()]).refine(([lo, hi]) => lo < hi)
const base = { version: z.literal(1), id: idSchema, title: shortText.optional() }
const functionSchema = z.strictObject({
  ...base, kind: z.literal('function'),
  xRange: range.optional(), yRange: range.optional(),
  series: z.array(z.strictObject({ expression: z.string().min(1).max(256), label: shortText.optional() })).min(1).max(3),
})
const statisticsSchema = z.strictObject({
  ...base, kind: z.enum(['bar', 'line', 'area']),
  categories: z.array(shortText).min(1).max(100).optional(),
  series: z.array(z.strictObject({
    label: shortText, values: z.array(z.number().nullable()).min(1).max(100), unit: shortText.optional(),
  })).min(1).max(3),
})
const scatterSchema = z.strictObject({
  ...base, kind: z.literal('scatter'),
  xLabel: shortText.optional(), yLabel: shortText.optional(),
  xRange: range.optional(), yRange: range.optional(),
  series: z.array(z.strictObject({
    label: shortText,
    unit: shortText.optional(),
    points: z.array(z.tuple([z.number(), z.number()])).min(1).max(200),
  })).min(1).max(3),
})
const pieSchema = z.strictObject({
  ...base, kind: z.enum(['pie', 'donut']),
  unit: shortText.optional(),
  items: z.array(z.strictObject({
    label: shortText,
    value: z.number().min(0),
  })).min(1).max(12),
})

export type FunctionPlot = Omit<z.infer<typeof functionSchema>, 'xRange' | 'yRange'> & {
  xRange: PlotRange; yRange: PlotRange
}
export type StatisticsPlot = Omit<z.infer<typeof statisticsSchema>, 'categories' | 'kind'> & {
  kind: 'bar' | 'line' | 'area'
  categories: string[]
}
export type ScatterPlot = z.infer<typeof scatterSchema>
type PiePlotBase = Omit<z.infer<typeof pieSchema>, 'kind'>
export type PiePlot = (PiePlotBase & { kind: 'pie' }) | (PiePlotBase & { kind: 'donut' })
export type PlotData = FunctionPlot | StatisticsPlot | ScatterPlot | PiePlot

export type PlotToken = {
  type: 'notePlot'
  raw: string
  source: string
  start: number
  end: number
  id?: string
  data?: PlotData
  expressions?: Expression[]
  error?: string
}

export const plotKindTitle: Record<PlotData['kind'], string> = {
  function: '函数图',
  bar: '柱状图',
  line: '折线图',
  area: '面积图',
  scatter: '散点图',
  pie: '饼图',
  donut: '环形图',
}

const parseSizeLimit = 128 * 1024
export function parsePlotData(json: string): Pick<PlotToken, 'data' | 'expressions' | 'error' | 'id'> {
  if (json.length > parseSizeLimit || new TextEncoder().encode(json).length > parseSizeLimit)
    return { error: '图块 JSON 超过 128 KiB' }
  const normalized = normalizeLegacyPlotJson(json)
  if (!normalized) return { error: '图块 JSON 无法读取' }
  const value: unknown = normalized.value
  const fields = value as { version?: unknown; kind?: unknown; id?: unknown } | null
  const id = idSchema.safeParse(fields?.id).data
  if (fields?.version !== 1) return { id, error: '图块缺少版本或版本不受支持' }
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

export const isPlot = (token: { type: string }): token is PlotToken => token.type === 'notePlot'
export const plotContent = (plot: PlotData) => canonicalJson(plot)
export const isValidNormalizedPlot = (json: string) => !parsePlotData(json).error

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
