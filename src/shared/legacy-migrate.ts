import { availableModes } from './layout.ts'
import { librarySchema, type MapLibrary } from './library.ts'
import type { KnowledgeMap, MapLayout, MapSnapshot, ViewLayout } from './map-types.ts'
import { idSchema } from './validate-map.ts'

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

const LEGACY_IMAGE_LINK = /(?<!!)\[图片\]\(((?:\.\.\/)*assets\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.image\.json)\)/gi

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

export interface PlotNormalizeResult {
  value: Record<string, unknown>
  migrated: boolean
  reasons: string[]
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

  // 1. version 归一化
  if (src.version === 1) {
    out.version = 1
  } else if (src.version === undefined || src.version === '1' || src.version === '1.0') {
    out.version = 1
    migrated = true
    reasons.push('补齐 version: 1')
  } else {
    // 明确声明了不受支持的更高版本，不做强制降级
    return { value: src, migrated: false, reasons: [] }
  }

  // 2. id 归一化
  const idRes = sanitizeId(src.id, rawJson)
  out.id = idRes.id
  if (idRes.changed) {
    migrated = true
    reasons.push('规范化图块 ID')
  }

  // 3. title 保留（兼容 name 别名）
  if (typeof src.title === 'string') out.title = src.title
  else if (typeof src.name === 'string') {
    out.title = src.name
    migrated = true
    reasons.push('将顶层 name 转为 title')
  }

  // 4. kind 别名归一化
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

  // 如果原对象还有未知多余字段（会导致 strictObject 拒绝），不要默默吞掉未知合法语义：
  // 仅当已知别名映射发生了改动时才返回 out；否则返回原对象由 strict schema 准确报错。
  if (!migrated) return { value: src, migrated: false, reasons: [] }
  return { value: out, migrated: true, reasons: [...new Set(reasons)] }
}

/**
 * 将历史布局（v1 无 mode、或历史 columns 模式、或残留已删除视图）无损规范化为 schemaVersion: 2。
 * 保留全部既有节点坐标（含 manual）与分组外框。
 */
export function migrateLegacyLayout(
  layout: MapLayout | undefined,
  map: KnowledgeMap,
): { layout: MapLayout | undefined; changed: boolean; changes: string[] } {
  if (!layout) return { layout: undefined, changed: false, changes: [] }
  const viewsById = new Map(map.views.map(v => [v.id, v]))
  const changes: string[] = []
  let changed = false

  if (layout.schemaVersion !== 2) {
    changed = true
    changes.push('layout.json 升级为 schemaVersion 2')
  }

  const nextViews: ViewLayout[] = []
  for (const viewLayout of layout.views) {
    const view = viewsById.get(viewLayout.viewId)
    if (!view) {
      changed = true
      changes.push(`清理已移除视图布局 ${viewLayout.viewId}`)
      continue
    }
    const allowed = availableModes(view)
    let mode = viewLayout.mode
    if (!mode) {
      mode = 'vertical'
      changed = true
      changes.push(`补齐视图 ${view.id} 排列模式`)
    } else if (mode === 'columns') {
      mode = allowed.includes('grid') ? 'grid' : 'vertical'
      changed = true
      changes.push(`将视图 ${view.id} 历史 columns 模式转为 ${mode}`)
    } else if (mode === 'grid' && !allowed.includes('grid')) {
      mode = 'vertical'
      changed = true
      changes.push(`将单区视图 ${view.id} 模式归一为 vertical`)
    }
    nextViews.push({
      ...viewLayout,
      mode,
    })
  }

  if (!changed) return { layout, changed: false, changes: [] }
  return {
    layout: {
      schemaVersion: 2,
      mapId: map.id,
      views: nextViews,
    },
    changed: true,
    changes: [...new Set(changes)],
  }
}

/**
 * 将历史目录索引（嵌套文件夹、孤儿 mapFolders / folderMapOrders、重复排序项）归一化为当前单层规范。
 */
export function migrateLegacyLibrary(
  raw: unknown,
): { data: MapLibrary; changed: boolean; changes: string[] } | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) return undefined

  const changes: string[] = []
  let changed = false
  if (raw.schemaVersion !== 1) {
    changed = true
    changes.push('补齐 library.json schemaVersion 1')
  }

  const rawFolders = Array.isArray(raw.folders) ? raw.folders : []
  if (!Array.isArray(raw.folders)) {
    changed = true
    changes.push('补齐 folders 列表')
  }

  type RawFolder = { id: string; title: string; parentId: string | null }
  const seenFolders = new Set<string>()
  const validRawFolders: RawFolder[] = []
  for (const item of rawFolders) {
    if (!isRecord(item) || typeof item.id !== 'string' || !idSchema.safeParse(item.id).success) {
      changed = true
      changes.push('清理无效文件夹条目')
      continue
    }
    if (seenFolders.has(item.id)) {
      changed = true
      changes.push('去重重复文件夹')
      continue
    }
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 120) : ''
    if (!title) {
      changed = true
      changes.push('清理空标题文件夹')
      continue
    }
    seenFolders.add(item.id)
    const parentId = typeof item.parentId === 'string' && idSchema.safeParse(item.parentId).success
      ? item.parentId
      : null
    if (item.parentId !== null && item.parentId !== undefined) {
      changed = true
      changes.push('展平历史嵌套文件夹为单层')
    }
    validRawFolders.push({ id: item.id, title, parentId })
  }

  // 按父级在前的稳定拓扑序展平，保持原嵌套阅读顺序
  const byId = new Map(validRawFolders.map(f => [f.id, f]))
  const children = new Map<string | null, RawFolder[]>()
  for (const folder of validRawFolders) {
    const parent = folder.parentId && byId.has(folder.parentId) && folder.parentId !== folder.id
      ? folder.parentId
      : null
    const list = children.get(parent) ?? []
    list.push(folder)
    children.set(parent, list)
  }
  const flattened: RawFolder[] = []
  const visited = new Set<string>()
  const visit = (folder: RawFolder) => {
    if (visited.has(folder.id)) return
    visited.add(folder.id)
    flattened.push({ id: folder.id, title: folder.title, parentId: null })
    for (const child of children.get(folder.id) ?? []) visit(child)
  }
  for (const root of children.get(null) ?? []) visit(root)
  for (const folder of validRawFolders) visit(folder)

  const folderIds = new Set(flattened.map(f => f.id))
  const mapFolders: Record<string, string> = {}
  if (isRecord(raw.mapFolders)) {
    for (const [mapId, folderId] of Object.entries(raw.mapFolders)) {
      if (!idSchema.safeParse(mapId).success || typeof folderId !== 'string' || !folderIds.has(folderId)) {
        changed = true
        changes.push('清理无效文件夹归属引用')
        continue
      }
      mapFolders[mapId] = folderId
    }
  } else if (raw.mapFolders !== undefined) {
    changed = true
    changes.push('重建 mapFolders 映射')
  }

  const orderedSeen = new Set<string>()
  let rootMapOrder: string[] | undefined
  if (Array.isArray(raw.rootMapOrder)) {
    rootMapOrder = []
    for (const id of raw.rootMapOrder) {
      if (typeof id !== 'string' || !idSchema.safeParse(id).success || orderedSeen.has(id)) {
        changed = true
        changes.push('清理根排序中的无效或重复项')
        continue
      }
      orderedSeen.add(id)
      rootMapOrder.push(id)
    }
  }

  let folderMapOrders: Record<string, string[]> | undefined
  if (isRecord(raw.folderMapOrders)) {
    folderMapOrders = {}
    for (const [folderId, list] of Object.entries(raw.folderMapOrders)) {
      if (!folderIds.has(folderId) || !Array.isArray(list)) {
        changed = true
        changes.push('清理无效文件夹排序键')
        continue
      }
      const cleaned: string[] = []
      for (const id of list) {
        if (typeof id !== 'string' || !idSchema.safeParse(id).success || orderedSeen.has(id)) {
          changed = true
          changes.push('清理文件夹排序中的无效或重复项')
          continue
        }
        orderedSeen.add(id)
        cleaned.push(id)
      }
      folderMapOrders[folderId] = cleaned
    }
  }

  const uniqueIds = (value: unknown, label: string): string[] | undefined => {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) { changed = true; changes.push(`清理无效 ${label}`); return undefined }
    const out: string[] = []
    const set = new Set<string>()
    for (const id of value) {
      if (typeof id !== 'string' || !idSchema.safeParse(id).success || set.has(id)) {
        changed = true
        changes.push(`去重或清理 ${label}`)
        continue
      }
      set.add(id)
      out.push(id)
    }
    return out
  }

  const deletedMapIds = uniqueIds(raw.deletedMapIds, 'deletedMapIds')
  const purgedMapIds = uniqueIds(raw.purgedMapIds, 'purgedMapIds')
  const purgingMapIds = uniqueIds(raw.purgingMapIds, 'purgingMapIds')
  const retiredCreateIds = uniqueIds(raw.retiredCreateIds, 'retiredCreateIds')
  const deletedMapTitles = isRecord(raw.deletedMapTitles)
    ? Object.fromEntries(
        Object.entries(raw.deletedMapTitles).filter(
          (entry): entry is [string, string] => idSchema.safeParse(entry[0]).success && typeof entry[1] === 'string',
        ),
      )
    : undefined

  const candidate: MapLibrary = {
    schemaVersion: 1,
    folders: flattened,
    mapFolders,
    ...(rootMapOrder !== undefined ? { rootMapOrder } : {}),
    ...(folderMapOrders !== undefined ? { folderMapOrders } : {}),
    ...(deletedMapIds !== undefined ? { deletedMapIds } : {}),
    ...(deletedMapTitles !== undefined ? { deletedMapTitles } : {}),
    ...(purgedMapIds !== undefined ? { purgedMapIds } : {}),
    ...(purgingMapIds !== undefined ? { purgingMapIds } : {}),
    ...(retiredCreateIds !== undefined ? { retiredCreateIds } : {}),
  }
  const checked = librarySchema.safeParse(candidate)
  if (!checked.success) return undefined

  // 若原始输入已经完全合法且未发生嵌套展平/清理，返回 changed = false
  if (!changed) {
    const direct = librarySchema.safeParse(raw)
    if (direct.success) return { data: direct.data, changed: false, changes: [] }
  }
  return { data: checked.data, changed: true, changes: [...new Set(changes)] }
}

/**
 * 规范化节点 Markdown 中的旧图片链接（补回遗漏的 !）与旧版 dsh-plot 图块 JSON。
 * 接收 parsePlot 回调以避免与 note-plot.ts 形成循环依赖。
 */
export function migrateLegacyMarkdown(
  markdown: string,
  validateNormalizedPlot: (normalizedJson: string) => boolean,
): { markdown: string; changed: boolean; changes: string[] } {
  if (!markdown) return { markdown, changed: false, changes: [] }
  const changes: string[] = []
  let text = markdown

  // 1. 修复遗漏 ! 的旧版插件图片引用
  if (text.includes('[图片](') && text.includes('.image.json')) {
    const next = text.replace(LEGACY_IMAGE_LINK, '![图片]($1)')
    if (next !== text) {
      text = next
      changes.push('修复旧图片引用语法')
    }
  }

  // 2. 规范化顶层 dsh-plot 围栏中的旧格式 JSON
  if (text.includes('dsh-plot')) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    const lines = text.split(/\r\n|\n/)
    let inFence = false
    let fenceTicks = 0
    let fenceKind = ''
    let bodyStart = -1
    let bodyLines: string[] = []
    let rewritten = false
    const result: string[] = []

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!inFence) {
        const open = /^ {0,3}(`{3,})([^`\s]*)[ \t]*$/.exec(line)
        if (open) {
          inFence = true
          fenceTicks = open[1].length
          fenceKind = open[2]
          bodyStart = i
          bodyLines = []
        }
        result.push(line)
        continue
      }
      const close = /^ {0,3}(`{3,})[ \t]*$/.exec(line)
      if (close && close[1].length >= fenceTicks) {
        if (fenceKind === 'dsh-plot') {
          const rawBody = bodyLines.join('\n')
          const normalized = normalizeLegacyPlotJson(rawBody)
          if (normalized?.migrated) {
            const formatted = JSON.stringify(normalized.value)
            if (validateNormalizedPlot(formatted)) {
              result.push(formatted)
              rewritten = true
              changes.push(...normalized.reasons)
            } else {
              result.push(...bodyLines)
            }
          } else {
            result.push(...bodyLines)
          }
        } else {
          result.push(...bodyLines)
        }
        result.push(line)
        inFence = false
        fenceTicks = 0
        fenceKind = ''
        bodyStart = -1
        bodyLines = []
      } else {
        bodyLines.push(line)
      }
    }
    if (inFence && bodyStart >= 0) {
      result.push(...bodyLines)
    }
    if (rewritten) {
      text = result.join(eol)
    }
  }

  return {
    markdown: text,
    changed: text !== markdown,
    changes: [...new Set(changes)],
  }
}

export interface LegacyMapMigrationPlan {
  needsMigration: boolean
  layout?: MapLayout
  notes: Record<string, string>
  changes: string[]
}

/**
 * 扫描整张地图快照中的旧格式布局与旧格式节点笔记，输出无损迁移计划。
 */
export function planLegacyMapMigration(
  snapshot: Pick<MapSnapshot, 'map' | 'layout' | 'notes'>,
  validateNormalizedPlot: (normalizedJson: string) => boolean,
): LegacyMapMigrationPlan {
  const changes: string[] = []
  const layoutResult = migrateLegacyLayout(snapshot.layout, snapshot.map)
  if (layoutResult.changed) changes.push(...layoutResult.changes)

  const notes: Record<string, string> = {}
  for (const node of snapshot.map.nodes) {
    const raw = snapshot.notes[node.id]
    if (!raw) continue
    const migrated = migrateLegacyMarkdown(raw, validateNormalizedPlot)
    if (migrated.changed) {
      notes[node.id] = migrated.markdown
      changes.push(...migrated.changes)
    }
  }

  const needsMigration = layoutResult.changed || Object.keys(notes).length > 0
  return {
    needsMigration,
    ...(layoutResult.changed ? { layout: layoutResult.layout } : {}),
    notes,
    changes: [...new Set(changes)],
  }
}
