import { availableModes } from './layout.ts'
import { librarySchema, type MapLibrary } from './library.ts'
import type { KnowledgeMap, MapLayout, MapSnapshot, ViewLayout } from './map-types.ts'
import {
  isValidNormalizedPlot,
  normalizeLegacyPlotJson,
  type PlotNormalizeResult,
} from './note-visual.ts'
import { idSchema } from './validate-map.ts'
import { scanVisualFences } from './visual-fence.ts'

export { normalizeLegacyPlotJson, type PlotNormalizeResult }

const LEGACY_IMAGE_LINK = /(?<!!)\[图片\]\(((?:\.\.\/)*assets\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.image\.json)\)/gi

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
 * 共用 `visual-fence.ts` 单一扫描器，不触碰 `dsh-svg`、外层代码块及无法修复的坏块。
 */
export function migrateLegacyMarkdown(
  markdown: string,
  validateNormalizedPlot: (normalizedJson: string) => boolean = isValidNormalizedPlot,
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
    const fences = scanVisualFences(text).filter(
      fence => !fence.indented && fence.closed && fence.kind === 'plot' && fence.bodyEndOffset > fence.bodyStartOffset,
    )
    if (fences.length > 0) {
      const pieces: string[] = []
      let cursor = 0
      let rewritten = false
      for (const fence of fences) {
        const normalized = normalizeLegacyPlotJson(fence.body)
        if (normalized?.migrated) {
          const formatted = JSON.stringify(normalized.value)
          if (validateNormalizedPlot(formatted)) {
            pieces.push(text.slice(cursor, fence.bodyStartOffset), formatted)
            cursor = fence.bodyEndOffset
            rewritten = true
            changes.push(...normalized.reasons)
          }
        }
      }
      if (rewritten) {
        pieces.push(text.slice(cursor))
        text = pieces.join('')
      }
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
  validateNormalizedPlot: (normalizedJson: string) => boolean = isValidNormalizedPlot,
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
