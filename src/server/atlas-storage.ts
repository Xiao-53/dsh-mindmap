import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import {
  DRAFT_DSL_FILENAME,
  DRAFT_NOTES_SUBDIR,
  DRAFTS_ROOT,
  formatDraftDirName,
  parseDraftRelativePath,
} from '../shared/draft-paths.ts'
import { digest, fingerprint } from '../shared/fingerprint.ts'
import { imageUrl, validateImage } from '../shared/image-resource.ts'
import { migrateLegacyLibrary } from '../shared/legacy-migrate.ts'
import { emptyLibrary, librarySchema, type LibraryState, type MapLibrary } from '../shared/library.ts'
import type { Diagnostic, KnowledgeMap, MapListing, MapSnapshot, ReadFile } from '../shared/map-types.ts'
import { collectLocalImageHrefs } from '../shared/note-markdown.ts'
import { validateLayout } from '../shared/validate-layout.ts'
import { mapSchema, validateMap } from '../shared/validate-map.ts'
import { normalizeNotePathKey } from '../shared/workspace-path.ts'
import type { TransactionPort } from './transaction.ts'
import {
  AtlasError,
  DATA_ROOT,
  DRAFTS_DIR,
  MAX_FILE_BYTES,
  errorCode,
  isAlreadyExistsError,
  isNotFoundError,
  localPath,
  mapPath,
  type WorkspaceFs,
} from './workspace-fs.ts'

export const MAX_DSL_FILE_BYTES = 16 * 1024 * 1024
export const MAX_NOTE_FILE_BYTES = 4 * 1024 * 1024
export const MAX_NOTES_DIR_TOTAL_BYTES = 48 * 1024 * 1024
export const MAX_RESOURCE_BYTES = 20 * 1024 * 1024
export const SNAPSHOT_CONCURRENCY = 8

const NODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/
const ASSET_JSON_PATTERN = /^assets\/[A-Za-z0-9_-]+\.image\.json$/
const IMAGE_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

const decodeUtf8 = (bytes: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true }).decode(bytes)

export interface FileRecord {
  bytes: Uint8Array
  version: string
  identity: string
}

export interface MapFilePort {
  workspaceKey: string
  read(path: string, mapId: string, assetsOnly?: boolean): Promise<FileRecord>
  verify?(path: string, mapId: string, assetsOnly?: boolean): Promise<{ version: string; identity: string }>
  absent(path: string): Promise<boolean>
  list(): Promise<string[]>
  listEntries?(mapId: string, relative: string): Promise<readonly { name: string; type: string }[]>
}

export interface SnapshotWithMeta {
  snapshot: MapSnapshot
  identities: Map<string, string>
  layoutAbsent: boolean
}

export interface SavedDslDraft {
  draftDir: string
  draftFile: string
  notesDir: string
}

export interface ReadDslResult {
  text: string
  draftDir: string
  draftFile: string
}

export interface ReadNotesResult {
  notes: Record<string, string>
  draftDir: string
  notesDir: string
}

export interface DraftPort {
  suggestDraftDir(topic: string, now?: Date): Promise<string>
  saveDslDraft(topic: string, dslText: string, now?: Date, preferredDraftDir?: string): Promise<SavedDslDraft>
  readDslFile(rawPath: string): Promise<ReadDslResult>
  readNotesDir(rawPath: string): Promise<ReadNotesResult>
}

export interface LibraryPort {
  read(): Promise<LibraryState>
  save(data: MapLibrary, version: string | null): Promise<LibraryState>
  create(title: string): Promise<string>
  rename(map: KnowledgeMap, title: string, version: string): Promise<void>
}

export interface AtlasStorage {
  readonly fs: WorkspaceFs
  readonly workspaceKey: string
  readonly mapPort: MapFilePort
  readonly drafts: DraftPort
  readonly library: LibraryPort
  transactionPort(mapId: string): TransactionPort
  readSnapshotWithMeta(
    mapId: string,
    allowResourceErrors?: boolean,
    options?: { omitResources?: boolean },
  ): Promise<SnapshotWithMeta>
  readSnapshot(
    mapId: string,
    allowResourceErrors?: boolean,
    options?: { omitResources?: boolean },
  ): Promise<MapSnapshot>
  readNodeResources(
    mapId: string,
    nodeIds?: readonly string[],
  ): Promise<{ resources: Record<string, string>; diagnostics: Diagnostic[] }>
  listMapHeaders(
    excluded?: ReadonlySet<string>,
    retired?: ReadonlySet<string>,
  ): Promise<MapListing>
  purgeVerifiedFiles(
    mapId: string,
    files: readonly { path: string; version: string }[],
    signal?: AbortSignal,
  ): Promise<void>
}

export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length) return
  let next = 0
  let firstError: unknown
  let hasError = false
  const run = async () => {
    while (next < items.length) {
      if (hasError) return
      const index = next++
      try {
        await worker(items[index], index)
      } catch (e) {
        if (!hasError) {
          hasError = true
          firstError = e
        }
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  if (hasError) throw firstError
}

export function resolveNoteAssetPath(noteRelPath: string, href: string): string {
  const clean = decodeURIComponent(href.split(/[?#]/)[0])
  const relative = localPath(posix.join(posix.dirname(noteRelPath), clean))
  if (!relative.startsWith('assets/')) {
    throw new AtlasError('path_outside_map', `本地资源必须位于 assets：${href}`)
  }
  return relative
}

export async function resolveImageAsset(
  bytes: Uint8Array,
  relative: string,
  href: string,
  includeUrl: boolean,
): Promise<{ byteLength: number; url?: string }> {
  if (relative.endsWith('.image.json')) {
    const image = await validateImage(JSON.parse(decodeUtf8(bytes)))
    if (relative !== `assets/${image.id}.image.json`) {
      throw new AtlasError('invalid_data', '图片身份与路径不符')
    }
    if (bytes.byteLength > MAX_RESOURCE_BYTES) {
      throw new AtlasError('resource_too_large', `单张图片资源超过 20 MiB 上限：${href}`)
    }
    return { byteLength: bytes.byteLength, url: includeUrl ? imageUrl(image) : undefined }
  }
  const mime = IMAGE_MIME_TYPES[posix.extname(relative).slice(1).toLowerCase()]
  if (!mime) {
    throw new AtlasError(
      'invalid_data',
      `资源类型不受支持：${href}；仅支持 png/jpg/jpeg/gif/webp`,
    )
  }
  if (bytes.byteLength > MAX_RESOURCE_BYTES) {
    throw new AtlasError('resource_too_large', `单张图片资源超过 20 MiB 上限：${href}`)
  }
  return {
    byteLength: bytes.byteLength,
    url: includeUrl ? `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` : undefined,
  }
}

// 只识别插件可证明归属的创建占位；未知文件、成功结果、活动/恢复记录均不隐藏。
export async function inspectCreatePlaceholder(
  port: MapFilePort,
  id: string,
  cleanupLock?: string,
) {
  if (!port.listEntries || !(await port.absent(mapPath(id, 'map.json')))) return undefined
  const root = await port.listEntries(id, '.')
  if (!root.some((e) => e.name === '.transactions' && e.type === 'directory')) return undefined
  if (root.some((e) => e.name !== '.transactions' && !(e.name === 'notes' && e.type === 'directory'))) {
    return undefined
  }
  if (root.some((e) => e.name === 'notes') && (await port.listEntries(id, 'notes')).length) {
    return undefined
  }
  const transactions = await port.listEntries(id, '.transactions')
  const operations = transactions.filter((e) => e.type === 'directory' && NODE_ID_PATTERN.test(e.name))
  const discarded = transactions.some((e) => e.name === 'discarded-create.json' && e.type === 'file')
  if (
    operations.length !== 1 ||
    transactions.length !== operations.length + (cleanupLock ? 1 : 0) + (discarded ? 1 : 0)
  ) {
    return undefined
  }
  if (cleanupLock) {
    if (!transactions.some((e) => e.name === 'active.json' && e.type === 'file')) return undefined
    if (decodeUtf8((await port.read(mapPath(id, '.transactions/active.json'), id)).bytes) !== cleanupLock) {
      return undefined
    }
  }
  const operationId = operations[0].name
  const expectedId =
    'map-' + (await digest(new TextEncoder().encode(JSON.stringify({ operationId })))).slice(0, 32)
  if (id !== expectedId) return undefined
  const prefix = `.transactions/${operationId}`
  const entries = await port.listEntries(id, prefix)
  if (
    (!entries.length && !discarded) ||
    entries.some((e) => e.type !== 'file' || !['reservation.json', 'failed.json'].includes(e.name))
  ) {
    return undefined
  }
  let request: string | undefined
  let state: 'reserved' | 'failed' | 'cleanup_pending' | 'discarded' = 'reserved'
  if (discarded) {
    const record = JSON.parse(
      decodeUtf8((await port.read(mapPath(id, '.transactions/discarded-create.json'), id)).bytes),
    )
    if (
      !record ||
      record.kind !== 'discarded_create' ||
      record.mapId !== id ||
      record.operationId !== operationId ||
      typeof record.request !== 'string' ||
      !/^[a-f0-9]{64}$/.test(record.request)
    ) {
      return undefined
    }
    request = record.request
  }
  for (const entry of entries) {
    const raw = decodeUtf8((await port.read(mapPath(id, `${prefix}/${entry.name}`), id)).bytes)
    let value = raw
    if (entry.name === 'failed.json') {
      const failure = JSON.parse(raw)
      if (
        !failure ||
        failure.kind !== 'failed_create' ||
        failure.operationId !== operationId ||
        typeof failure.code !== 'string'
      ) {
        return undefined
      }
      value = failure.request
      state = 'failed'
    }
    if (
      typeof value !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value) ||
      (request !== undefined && request !== value)
    ) {
      return undefined
    }
    request = value
  }
  // 中断在“写失败记录→删占位”之间时，不能声称占位已释放。
  if (entries.some((e) => e.name === 'reservation.json')) state = 'reserved'
  if (discarded) state = entries.length ? 'cleanup_pending' : 'discarded'
  if (
    !(await port.absent(mapPath(id, 'map.json'))) ||
    !(await port.absent(mapPath(id, '.transactions/purge.json')))
  ) {
    return undefined
  }
  if (!cleanupLock && !(await port.absent(mapPath(id, '.transactions/active.json')))) {
    return undefined
  }
  return { mapId: id, operationId, request: request!, state }
}

async function listedPlaceholder(port: MapFilePort, id: string) {
  try {
    return await inspectCreatePlaceholder(port, id)
  } catch {
    return undefined
  }
}

async function hasOnlyEmptySubdirs(
  port: MapFilePort,
  id: string,
  rel: string,
  depth = 0,
): Promise<boolean> {
  if (!port.listEntries || depth > 8) return false
  const entries = await port.listEntries(id, rel)
  for (const entry of entries) {
    if (entry.type !== 'directory') return false
    const nextRel = rel === '.' ? entry.name : `${rel}/${entry.name}`
    if (!(await hasOnlyEmptySubdirs(port, id, nextRel, depth + 1))) return false
  }
  return true
}

export async function isCompactedEmptyDir(port: MapFilePort, id: string): Promise<boolean> {
  if (
    !(await port.absent(mapPath(id, 'map.json'))) ||
    !(await port.absent(mapPath(id, '.transactions/active.json'))) ||
    !(await port.absent(mapPath(id, '.transactions/purge.json'))) ||
    !(await port.absent(mapPath(id, '.transactions/discarded-create.json')))
  ) {
    return false
  }
  if (!port.listEntries) return true
  const root = await port.listEntries(id, '.')
  for (const entry of root) {
    if (entry.type !== 'directory') return false
    if (!['.transactions', 'notes', 'assets'].includes(entry.name)) return false
    if (!(await hasOnlyEmptySubdirs(port, id, entry.name))) return false
  }
  return true
}

export async function readSnapshotWithMeta(
  port: MapFilePort,
  mapId: string,
  allowResourceErrors = false,
  options?: { omitResources?: boolean },
): Promise<SnapshotWithMeta> {
  const omitResources = options?.omitResources ?? false
  const resourceErrors: Diagnostic[] = []
  const files: ReadFile[] = []
  const recordedPaths = new Set<string>()
  const records = new Map<string, FileRecord>()
  const digests = new Map<string, string>()
  const inFlight = new Map<string, Promise<{ record: FileRecord; fileDigest: string }>>()
  let totalResourceBytes = 0

  async function fetchFile(
    relative: string,
    assetsOnly = false,
  ): Promise<{ path: string; record: FileRecord; fileDigest: string }> {
    const path = mapPath(mapId, relative)
    const cached = records.get(path)
    if (cached) {
      return { path, record: cached, fileDigest: digests.get(path)! }
    }
    let pending = inFlight.get(path)
    if (!pending) {
      pending = (async () => {
        const record = await port.read(path, mapId, assetsOnly)
        const fileDigest = await digest(record.bytes)
        records.set(path, record)
        digests.set(path, fileDigest)
        return { record, fileDigest }
      })()
      inFlight.set(path, pending)
      pending.catch(() => {
        inFlight.delete(path)
      })
    }
    const resolved = await pending
    return { path, ...resolved }
  }

  function recordFile(path: string) {
    if (recordedPaths.has(path)) return
    const record = records.get(path)
    const fileDigest = digests.get(path)
    if (!record || fileDigest === undefined) return
    recordedPaths.add(path)
    files.push({
      path,
      version: record.version,
      digest: fileDigest,
    })
  }

  const mapEntry = await fetchFile('map.json')
  recordFile(mapEntry.path)
  const structure = validateMap(JSON.parse(decodeUtf8(mapEntry.record.bytes)), mapId)
  if (!structure.ok) {
    throw new AtlasError('invalid_data', '地图结构校验失败', structure.diagnostics)
  }
  const map = structure.value

  const [activeAbsent, purgeAbsent, layoutAbsent] = await Promise.all([
    port.absent(mapPath(mapId, '.transactions/active.json')),
    port.absent(mapPath(mapId, '.transactions/purge.json')),
    port.absent(mapPath(mapId, 'layout.json')),
  ])
  if (!activeAbsent) {
    throw new AtlasError('recovery_required', '地图存在活动或待恢复操作，暂不开放')
  }
  if (!purgeAbsent) {
    throw new AtlasError('purge_pending', '地图正在永久删除或已删除；请在回收站重试未完成的删除')
  }

  let layoutInput: unknown = undefined
  if (!layoutAbsent) {
    const layoutEntry = await fetchFile('layout.json')
    recordFile(layoutEntry.path)
    layoutInput = JSON.parse(decodeUtf8(layoutEntry.record.bytes))
  }
  const layout = validateLayout(layoutInput, map)
  if (!layout.ok) {
    throw new AtlasError('invalid_layout', '布局文件校验失败', layout.diagnostics)
  }

  const notes: Record<string, string> = Object.create(null)
  const resources: Record<string, string> = Object.create(null)
  const notePathKeys = new Set<string>()
  const noteTargets: { nodeIndex: number; nodeId: string; path: string }[] = []
  for (let i = 0; i < map.nodes.length; i++) {
    const node = map.nodes[i]
    notes[node.id] = ''
    if (!node.notePath) continue
    const path = localPath(node.notePath)
    const pathKey = normalizeNotePathKey(path)
    if (notePathKeys.has(pathKey)) {
      throw new AtlasError('invalid_data', `不同节点引用了同一笔记路径：${path}`)
    }
    notePathKeys.add(pathKey)
    if (!/\.md$/i.test(path) || /(^|\/)(exports|\.transactions)(\/|$)/.test(path)) {
      throw new AtlasError('invalid_data', `${node.id} 的 notePath 必须是地图内 Markdown 文件`)
    }
    noteTargets.push({ nodeIndex: i, nodeId: node.id, path })
  }

  const noteResults = new Array<
    { path: string; fullPath: string; record: FileRecord; text: string } | undefined
  >(noteTargets.length)
  await runBounded(noteTargets, SNAPSHOT_CONCURRENCY, async (item, index) => {
    const fetched = await fetchFile(item.path)
    noteResults[index] = {
      path: item.path,
      fullPath: fetched.path,
      record: fetched.record,
      text: decodeUtf8(fetched.record.bytes),
    }
  })

  const noteIdentities = new Set<string>()
  const assetRefs: {
    nodeId: string
    href: string
    relative: string
    noteIndex: number
  }[] = []
  const uniqueAssetRelatives: string[] = []
  const seenAssetRelatives = new Set<string>()

  for (let i = 0; i < noteTargets.length; i++) {
    const target = noteTargets[i]
    const loaded = noteResults[i]!
    if (noteIdentities.has(loaded.record.identity)) {
      throw new AtlasError('invalid_data', `不同节点引用了同一笔记文件：${target.path}`)
    }
    noteIdentities.add(loaded.record.identity)
    notes[target.nodeId] = loaded.text
    for (const href of collectLocalImageHrefs(loaded.text)) {
      const relative = resolveNoteAssetPath(target.path, href)
      assetRefs.push({ nodeId: target.nodeId, href, relative, noteIndex: i })
      if (!seenAssetRelatives.has(relative)) {
        seenAssetRelatives.add(relative)
        uniqueAssetRelatives.push(relative)
      }
    }
  }

  const assetOutcome = new Map<
    string,
    { ok: true; fullPath: string; record: FileRecord } | { ok: false; error: unknown }
  >()
  await runBounded(uniqueAssetRelatives, SNAPSHOT_CONCURRENCY, async (relative) => {
    try {
      const fetched = await fetchFile(relative, true)
      assetOutcome.set(relative, { ok: true, fullPath: fetched.path, record: fetched.record })
    } catch (e) {
      assetOutcome.set(relative, { ok: false, error: e })
    }
  })

  const resolvedAssetCache = new Map<string, { byteLength: number; url?: string }>()
  let refCursor = 0
  for (let i = 0; i < noteTargets.length; i++) {
    const loaded = noteResults[i]!
    recordFile(loaded.fullPath)
    while (refCursor < assetRefs.length && assetRefs[refCursor].noteIndex === i) {
      const ref = assetRefs[refCursor++]
      const outcome = assetOutcome.get(ref.relative)!
      try {
        if (!outcome.ok) throw outcome.error
        recordFile(outcome.fullPath)
        let resolved = resolvedAssetCache.get(ref.relative)
        if (!resolved) {
          resolved = await resolveImageAsset(
            outcome.record.bytes,
            ref.relative,
            ref.href,
            !omitResources,
          )
          resolvedAssetCache.set(ref.relative, resolved)
        }
        if (!omitResources) {
          totalResourceBytes += resolved.byteLength
          if (totalResourceBytes > MAX_RESOURCE_BYTES) {
            throw new AtlasError(
              'resource_too_large',
              `单图内联图片资源超过 20 MiB 上限：${ref.href}`,
            )
          }
          if (resolved.url) resources[`${ref.nodeId}:${ref.href}`] = resolved.url
        }
      } catch (e) {
        if (
          !allowResourceErrors ||
          !(
            isNotFoundError(e) ||
            ['invalid_data', 'invalid_image', 'too_large', 'resource_too_large'].includes(
              errorCode(e),
            )
          )
        ) {
          throw e
        }
        resourceErrors.push({
          path: `${ref.nodeId}:${ref.href}`,
          code: errorCode(e) === 'resource_too_large' ? 'resource_too_large' : 'resource_unavailable',
          message: String(e),
        })
      }
    }
  }

  if (port.verify) {
    const verify = port.verify
    await runBounded(files, SNAPSHOT_CONCURRENCY, async (file) => {
      const isAsset = file.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`)
      const checked = await verify(file.path, mapId, isAsset)
      if (
        checked.version !== file.version ||
        checked.identity !== records.get(file.path)?.identity
      ) {
        throw new AtlasError('version_conflict', `${file.path} 加载期间已变化`)
      }
    })
  } else {
    for (const file of files) {
      const isAsset = file.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`)
      const again = await port.read(file.path, mapId, isAsset)
      if (
        again.version !== file.version ||
        (await digest(again.bytes)) !== file.digest ||
        again.identity !== records.get(file.path)?.identity
      ) {
        throw new AtlasError('version_conflict', `${file.path} 加载期间已变化`)
      }
    }
  }

  const [layoutStillAbsent, activeStillAbsent] = await Promise.all([
    layoutAbsent ? port.absent(mapPath(mapId, 'layout.json')) : Promise.resolve(true),
    port.absent(mapPath(mapId, '.transactions/active.json')),
  ])
  if (layoutAbsent && !layoutStillAbsent) {
    throw new AtlasError('version_conflict', '加载期间新增了布局')
  }
  if (!activeStillAbsent) {
    throw new AtlasError('recovery_required', '读取期间地图开始提交')
  }

  const identities = new Map<string, string>()
  for (const file of files) {
    const identity = records.get(file.path)?.identity
    if (identity !== undefined) identities.set(file.path, identity)
  }

  const snapshot: MapSnapshot = {
    map,
    layout: layout.value,
    notes,
    resources,
    files,
    fingerprint: resourceErrors.length ? '' : await fingerprint(files),
    writable: !resourceErrors.length,
    diagnostics: resourceErrors,
    workspaceKey: port.workspaceKey,
  }
  return { snapshot, identities, layoutAbsent }
}

export async function readSnapshot(
  port: MapFilePort,
  mapId: string,
  allowResourceErrors = false,
  options?: { omitResources?: boolean },
): Promise<MapSnapshot> {
  return (await readSnapshotWithMeta(port, mapId, allowResourceErrors, options)).snapshot
}

export async function readNodeResources(
  port: MapFilePort,
  mapId: string,
  nodeIds?: readonly string[],
): Promise<{ resources: Record<string, string>; diagnostics: Diagnostic[] }> {
  const assertClean = async () => {
    if (!(await port.absent(mapPath(mapId, '.transactions/active.json')))) {
      throw new AtlasError('recovery_required', '地图存在活动或待恢复操作，暂不开放')
    }
    if (!(await port.absent(mapPath(mapId, '.transactions/purge.json')))) {
      throw new AtlasError('purge_pending', '地图正在永久删除或已删除；请在回收站重试未完成的删除')
    }
  }
  await assertClean()
  const mapRecord = await port.read(mapPath(mapId, 'map.json'), mapId)
  const structure = validateMap(JSON.parse(decodeUtf8(mapRecord.bytes)), mapId)
  if (!structure.ok) {
    throw new AtlasError('invalid_data', '地图结构校验失败', structure.diagnostics)
  }
  const map = structure.value
  const targetSet = nodeIds?.length ? new Set(nodeIds) : undefined
  const targetNodes = targetSet ? map.nodes.filter((node) => targetSet.has(node.id)) : map.nodes
  const cachedAssets = new Map<string, FileRecord>()
  const resources: Record<string, string> = Object.create(null)
  const diagnostics: Diagnostic[] = []
  let totalResourceBytes = 0
  for (const node of targetNodes) {
    if (!node.notePath) continue
    const path = localPath(node.notePath)
    if (!/\.md$/i.test(path) || /(^|\/)(exports|\.transactions)(\/|$)/.test(path)) {
      throw new AtlasError('invalid_data', `${node.id} 的 notePath 必须是地图内 Markdown 文件`)
    }
    const noteRecord = await port.read(mapPath(mapId, path), mapId)
    const text = decodeUtf8(noteRecord.bytes)
    for (const href of collectLocalImageHrefs(text)) {
      const relative = resolveNoteAssetPath(path, href)
      try {
        const fullPath = mapPath(mapId, relative)
        let asset = cachedAssets.get(fullPath)
        if (!asset) {
          asset = await port.read(fullPath, mapId, true)
          cachedAssets.set(fullPath, asset)
        }
        const resolved = await resolveImageAsset(asset.bytes, relative, href, true)
        totalResourceBytes += resolved.byteLength
        if (totalResourceBytes > MAX_RESOURCE_BYTES) {
          throw new AtlasError(
            'resource_too_large',
            `单次按需加载图片资源超过 20 MiB 上限：${href}`,
          )
        }
        if (resolved.url) resources[`${node.id}:${href}`] = resolved.url
      } catch (e) {
        if (
          !(
            isNotFoundError(e) ||
            ['invalid_data', 'invalid_image', 'too_large', 'resource_too_large'].includes(
              errorCode(e),
            )
          )
        ) {
          throw e
        }
        diagnostics.push({
          path: `${node.id}:${href}`,
          code: errorCode(e) === 'resource_too_large' ? 'resource_too_large' : 'resource_unavailable',
          message: String(e),
        })
      }
    }
  }
  await assertClean()
  return { resources, diagnostics }
}

/**
 * Lightweight header-only map listing shared by DSH sidebar and MCP `atlas_list`.
 * Only reads `map.json` headers and transaction state markers — never reads `notes/*.md`, `assets/*`, or `layout.json`.
 */
export async function listMapHeaders(
  port: MapFilePort,
  excluded: ReadonlySet<string> = new Set(),
  retired: ReadonlySet<string> = new Set(),
): Promise<MapListing> {
  const allIds = (await port.list()).filter((id) => id !== DRAFTS_DIR)
  const directoryCount = allIds.length
  let retiredCount = 0
  for (const id of allIds) {
    if (retired.has(id)) retiredCount++
  }
  const ids = allIds.filter((id) => !excluded.has(id))
  const entries: (MapListing['maps'][number] | Diagnostic | undefined)[] = new Array(ids.length)
  const incompleteCreates: NonNullable<MapListing['incompleteCreates']> = []
  let next = 0
  const worker = async () => {
    while (next < ids.length) {
      const index = next++
      const id = ids[index]
      try {
        const placeholder = await listedPlaceholder(port, id)
        if (placeholder) {
          if (placeholder.state === 'discarded') {
            if (!retired.has(id)) retiredCount++
          } else {
            incompleteCreates.push({
              mapId: id,
              operationId: placeholder.operationId,
              state: placeholder.state,
            })
          }
          continue
        }
        if (retired.has(id) && (await isCompactedEmptyDir(port, id))) continue
        const inactive = async () => {
          if (!(await port.absent(mapPath(id, '.transactions/active.json')))) {
            throw new AtlasError('recovery_required', '地图正在提交或待恢复')
          }
          if (!(await port.absent(mapPath(id, '.transactions/purge.json')))) {
            if (!retired.has(id)) retiredCount++
            throw new AtlasError('purge_pending', '地图正在永久删除或已删除')
          }
        }
        await inactive()
        const record = await port.read(mapPath(id, 'map.json'), id)
        const checked = validateMap(JSON.parse(decodeUtf8(record.bytes)), id)
        if (!checked.ok) {
          throw new AtlasError('invalid_data', '地图结构校验失败', checked.diagnostics)
        }
        await inactive()
        entries[index] = { id, title: checked.value.title }
      } catch (e) {
        entries[index] = {
          path: `${DATA_ROOT}/${id}`,
          code: errorCode(e),
          message: e instanceof Error ? e.message : String(e),
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker))
  return {
    maps: entries.filter((entry): entry is MapListing['maps'][number] => !!entry && 'id' in entry),
    diagnostics: entries.filter((entry): entry is Diagnostic => !!entry && 'path' in entry),
    incompleteCreates: incompleteCreates.sort((a, b) => a.mapId.localeCompare(b.mapId)),
    capacity: { directoryCount, retiredCount, warningThreshold: 500 },
  }
}

/**
 * Single deep storage module shared 100% by DSH host, Node MCP server, and InMemoryFs tests.
 * Owns all path containment rules, size caps, BOM stripping, case-insensitive nodeId checks,
 * empty-note guards, draft allocation, legacy library rescue, and conditional file operations.
 */
export function createAtlasStorage(fs: WorkspaceFs): AtlasStorage {
  const checkAborted = () => {
    fs.signal?.throwIfAborted()
  }

  async function assertDataRoot() {
    await fs.resolveContained(DATA_ROOT, '.', {
      message: '地图数据目录越过工作区边界',
    })
  }

  async function assertMapTarget(
    relPath: string,
    mapId: string,
    opts?: {
      assetsOnly?: boolean
      allowMapDir?: boolean
      requireRegularFile?: boolean
      strictAssetJson?: boolean
    },
  ): Promise<string> {
    const mapDir = mapPath(mapId, '.')
    await assertDataRoot()
    await fs.resolveContained(mapDir, DATA_ROOT, {
      message: `地图目录越过数据边界：${mapId}`,
    })
    const identity = await fs.resolveContained(relPath, mapDir, {
      allowEqual: opts?.allowMapDir,
      message: `真实路径越过地图边界：${relPath}`,
    })
    if (opts?.assetsOnly || opts?.strictAssetJson) {
      const assetsDir = mapPath(mapId, 'assets')
      await fs.resolveContained(assetsDir, mapDir, {
        message: `资源目录越过地图边界：${relPath}`,
      })
      await fs.resolveContained(relPath, assetsDir, {
        message: `资源不在本图 assets：${relPath}`,
      })
    }
    if (opts?.requireRegularFile) {
      const entry = await fs.lstat(relPath)
      if (entry && entry.type !== 'file') {
        throw new AtlasError('path_outside_map', '写入目标必须为普通文件')
      }
    }
    return identity
  }

  async function assertLibraryTarget(relPath: string, mapId?: string) {
    await assertDataRoot()
    await fs.resolveContained(relPath, DATA_ROOT, {
      message: '目录索引或新导图越过工作区数据边界',
    })
    if (mapId) {
      await fs.resolveContained(relPath, mapPath(mapId, '.'), {
        message: '名称写入越过地图边界',
      })
    }
    const entry = await fs.lstat(relPath)
    if (entry && entry.type !== 'file') {
      throw new AtlasError('invalid_data', '目标必须是普通文件')
    }
  }

  async function assertDraftAncestors(relSubdir?: string) {
    await assertDataRoot()
    await fs.resolveContained(DRAFTS_ROOT, DATA_ROOT, {
      message: '草稿目录越过工作区边界',
    })
    const dataLstat = await fs.lstat(DATA_ROOT)
    if (dataLstat?.type === 'symlink') {
      throw new AtlasError('path_outside_map', '拒绝符号链接数据目录')
    }
    if (dataLstat && dataLstat.type !== 'directory') {
      throw new AtlasError('invalid_data', '地图数据目录必须是普通目录')
    }
    const draftsLstat = await fs.lstat(DRAFTS_ROOT)
    if (draftsLstat?.type === 'symlink') {
      throw new AtlasError('path_outside_map', '拒绝符号链接草稿根目录')
    }
    if (draftsLstat && draftsLstat.type !== 'directory') {
      throw new AtlasError('invalid_data', '草稿根目录必须是普通目录')
    }
    if (relSubdir) {
      await fs.resolveContained(relSubdir, DRAFTS_ROOT, {
        message: `草稿子目录越过边界：${relSubdir}`,
      })
      const subLstat = await fs.lstat(relSubdir)
      if (subLstat?.type === 'symlink') {
        throw new AtlasError('path_outside_map', `拒绝符号链接草稿子目录：${relSubdir}`)
      }
      if (subLstat && subLstat.type !== 'directory') {
        throw new AtlasError('invalid_data', `草稿子目录必须是普通目录：${relSubdir}`)
      }
    }
    return { draftsExists: Boolean(draftsLstat) }
  }

  const mapPort: MapFilePort = {
    workspaceKey: fs.workspaceKey,

    async read(path, mapId, assetsOnly) {
      checkAborted()
      const firstId = await assertMapTarget(path, mapId, { assetsOnly })
      const rec = await fs.readBytes(path, { maxBytes: MAX_FILE_BYTES })
      const secondId = await assertMapTarget(path, mapId, { assetsOnly })
      if (secondId !== firstId) {
        throw new AtlasError('version_conflict', `${path} 读取期间身份或版本变化`)
      }
      return { bytes: rec.bytes, version: rec.version, identity: secondId }
    },

    async verify(path, mapId, assetsOnly) {
      checkAborted()
      const identity = await assertMapTarget(path, mapId, { assetsOnly })
      const info = await fs.stat(path)
      if (!info) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      }
      return { version: info.version, identity }
    },

    async absent(path) {
      checkAborted()
      const id = path.split('/')[1]
      if (id) await assertMapTarget(path, id)
      return (await fs.stat(path)) === null
    },

    async list() {
      checkAborted()
      await assertDataRoot()
      const dataLstat = await fs.lstat(DATA_ROOT)
      if (dataLstat?.type === 'symlink') {
        throw new AtlasError('path_outside_map', '拒绝符号链接数据目录')
      }
      if (dataLstat && dataLstat.type !== 'directory') {
        throw new AtlasError('invalid_data', '地图数据目录必须是普通目录')
      }
      const entries = await fs.listDir(DATA_ROOT)
      if (!entries) return []
      return entries
        .filter((e) => e.type === 'directory' && e.name !== DRAFTS_DIR)
        .map((e) => e.name)
    },

    async listEntries(id, relative) {
      checkAborted()
      const rel = mapPath(id, relative)
      await assertMapTarget(rel, id, { allowMapDir: true })
      const dirInfo = await fs.lstat(rel)
      if (!dirInfo || dirInfo.type !== 'directory') {
        throw new AtlasError('invalid_data', '占位目录必须为普通目录')
      }
      const rawEntries = await fs.listDir(rel)
      if (!rawEntries) {
        throw new AtlasError('invalid_data', '占位目录必须为普通目录')
      }
      for (const child of rawEntries) {
        const childInfo = await fs.lstat(`${rel}/${child.name}`)
        if (!childInfo || childInfo.type !== child.type) {
          throw new AtlasError('version_conflict', '占位目录含链接或读取期间发生变化')
        }
      }
      return rawEntries
    },
  }

  function transactionPort(mapId: string): TransactionPort {
    async function resolveTxTarget(path: string): Promise<string> {
      const relative = mapPath(mapId, path)
      await assertMapTarget(relative, mapId, {
        strictAssetJson: ASSET_JSON_PATTERN.test(path),
        requireRegularFile: true,
      })
      return relative
    }

    return {
      async read(path) {
        const relative = await resolveTxTarget(path)
        const record = await fs.readText(relative)
        if (!record) return null
        return { text: record.text, version: record.version }
      },
      async put(path, text, expected) {
        const relative = await resolveTxTarget(path)
        return fs.writeIfMatch(relative, text, expected)
      },
      async remove(path, expected) {
        const relative = await resolveTxTarget(path)
        await fs.removeIfMatch(relative, expected)
      },
    }
  }

  const library: LibraryPort = {
    async read(): Promise<LibraryState> {
      checkAborted()
      const rel = `${DATA_ROOT}/library.json`
      await assertLibraryTarget(rel)
      const record = await fs.readText(rel)
      if (!record) {
        return { data: emptyLibrary(), version: null, workspaceKey: fs.workspaceKey }
      }
      const raw = JSON.parse(record.text)
      const direct = librarySchema.safeParse(raw)
      let data: MapLibrary
      let legacyMigrated = false
      if (direct.success) {
        data = direct.data
      } else {
        const rescued = migrateLegacyLibrary(raw)
        if (!rescued) throw direct.error
        data = rescued.data
        legacyMigrated = rescued.changed
      }
      return {
        data,
        version: record.version,
        workspaceKey: fs.workspaceKey,
        ...(legacyMigrated ? { legacyMigrated: true } : {}),
      }
    },

    async save(data: MapLibrary, version: string | null): Promise<LibraryState> {
      checkAborted()
      const checked = librarySchema.parse(data)
      const rel = `${DATA_ROOT}/library.json`
      await assertLibraryTarget(rel)
      await fs.writeIfMatch(rel, `${JSON.stringify(checked, null, 2)}\n`, version)
      return library.read()
    },

    async create(title: string): Promise<string> {
      checkAborted()
      const id = randomUUID()
      const map = mapSchema.parse({
        schemaVersion: 1,
        id,
        title,
        rootViewId: 'root',
        nodes: [],
        views: [{ id: 'root', title, parentViewId: null, groups: [], occurrences: [], relationIds: [] }],
        relations: [],
      })
      const rel = `${DATA_ROOT}/${id}/map.json`
      await assertLibraryTarget(rel)
      await fs.writeIfMatch(rel, `${JSON.stringify(map, null, 2)}\n`, null)
      return id
    },

    async rename(map: KnowledgeMap, title: string, version: string): Promise<void> {
      checkAborted()
      const rel = `${DATA_ROOT}/${map.id}/map.json`
      await assertLibraryTarget(rel, map.id)
      const checked = mapSchema.parse({
        ...map,
        title,
        views: map.views.map((view) =>
          view.id === map.rootViewId && view.title === map.title ? { ...view, title } : view,
        ),
      })
      await fs.writeIfMatch(rel, `${JSON.stringify(checked, null, 2)}\n`, version)
    },
  }

  async function listDraftSubdirs(): Promise<string[]> {
    const { draftsExists } = await assertDraftAncestors()
    if (!draftsExists) return []
    const entries = await fs.listDir(DRAFTS_ROOT)
    return entries ? entries.map((e) => e.name) : []
  }

  const drafts: DraftPort = {
    async suggestDraftDir(topic, now) {
      checkAborted()
      const existing = await listDraftSubdirs()
      return `${DRAFTS_ROOT}/${formatDraftDirName(topic, now, existing)}`
    },

    async saveDslDraft(topic, dslText, now, preferredDraftDir) {
      checkAborted()
      if (fs.readOnly) {
        throw new AtlasError('permission_denied', '只读模式不能创建草稿')
      }
      if (Buffer.byteLength(dslText, 'utf8') > MAX_DSL_FILE_BYTES) {
        throw new AtlasError('resource_too_large', 'DSL 草稿超过 16 MiB 上限')
      }
      const trySaveInDir = async (draftDir: string): Promise<SavedDslDraft | null> => {
        const draftFile = `${draftDir}/${DRAFT_DSL_FILENAME}`
        const notesDir = `${draftDir}/${DRAFT_NOTES_SUBDIR}`
        await assertDraftAncestors(draftDir)

        const fileLstat = await fs.lstat(draftFile)
        if (fileLstat) return null
        await fs.resolveContained(draftFile, draftDir, {
          message: `草稿结构文件越界：${draftFile}`,
        })
        try {
          await fs.writeIfMatch(draftFile, dslText, null)
        } catch (e) {
          if (isAlreadyExistsError(e)) return null
          throw e
        }

        await fs.resolveContained(notesDir, draftDir, {
          message: `草稿笔记目录越界：${notesDir}`,
        })
        await fs.ensureDir(notesDir)
        return { draftDir, draftFile, notesDir }
      }

      if (preferredDraftDir) {
        const parsed = parseDraftRelativePath(`${preferredDraftDir}/${DRAFT_DSL_FILENAME}`, fs.workspaceKey)
        if (parsed.ok) {
          const reused = await trySaveInDir(parsed.value.draftDir)
          if (reused) return reused
        }
      }

      const existing = new Set(await listDraftSubdirs())
      for (let attempt = 0; attempt < 100; attempt++) {
        checkAborted()
        const subdir = formatDraftDirName(topic, now, existing)
        const saved = await trySaveInDir(`${DRAFTS_ROOT}/${subdir}`)
        if (saved) return saved
        existing.add(subdir)
      }
      throw new AtlasError('version_conflict', '无法为本次草稿分配可用目录，请稍后重试')
    },

    async readDslFile(rawPath) {
      checkAborted()
      const parsed = parseDraftRelativePath(rawPath, fs.workspaceKey)
      if (!parsed.ok) throw new AtlasError(parsed.code, parsed.message)
      const { relativePath, draftDir } = parsed.value
      await assertDraftAncestors(draftDir)

      const entry = await fs.lstat(relativePath)
      if (!entry) throw new AtlasError('invalid_data', `草稿结构文件不存在：${rawPath}`)
      if (entry.type === 'symlink') {
        throw new AtlasError('path_outside_map', `拒绝符号链接草稿文件：${rawPath}`)
      }
      if (entry.type !== 'file') {
        throw new AtlasError('invalid_data', `dslFile 必须是普通文件：${rawPath}`)
      }
      await fs.resolveContained(relativePath, draftDir, {
        message: `草稿结构文件越过边界：${rawPath}`,
      })
      if (entry.size !== undefined && entry.size > MAX_DSL_FILE_BYTES) {
        throw new AtlasError('resource_too_large', `dslFile 超过 16 MiB 上限：${rawPath}`)
      }
      const record = await fs.readText(relativePath, { maxBytes: MAX_DSL_FILE_BYTES })
      if (!record) throw new AtlasError('invalid_data', `草稿结构文件不存在：${rawPath}`)
      if (Buffer.byteLength(record.text, 'utf8') > MAX_DSL_FILE_BYTES) {
        throw new AtlasError('resource_too_large', `dslFile 超过 16 MiB 上限：${rawPath}`)
      }
      return {
        text: record.text.replace(/^\uFEFF/, ''),
        draftDir,
        draftFile: relativePath,
      }
    },

    async readNotesDir(rawPath) {
      checkAborted()
      const parsed = parseDraftRelativePath(rawPath, fs.workspaceKey)
      if (!parsed.ok) throw new AtlasError(parsed.code, parsed.message)
      const { relativePath, draftDir } = parsed.value
      await assertDraftAncestors(draftDir)

      const dirEntry = await fs.lstat(relativePath)
      if (!dirEntry) throw new AtlasError('invalid_data', `notesDir 不存在：${rawPath}`)
      if (dirEntry.type === 'symlink') {
        throw new AtlasError('path_outside_map', `拒绝符号链接 notesDir：${rawPath}`)
      }
      if (dirEntry.type !== 'directory') {
        throw new AtlasError('invalid_data', `notesDir 必须是目录：${rawPath}`)
      }
      await fs.resolveContained(relativePath, draftDir, {
        message: `notesDir 越过草稿边界：${rawPath}`,
      })

      const rawEntries = [...((await fs.listDir(relativePath)) ?? [])].sort((a, b) =>
        a.name.localeCompare(b.name),
      )

      const notes: Record<string, string> = {}
      const seenLower = new Set<string>()
      let totalBytes = 0

      for (const entry of rawEntries) {
        if (!/\.md$/i.test(entry.name)) continue
        const childRel = `${relativePath}/${entry.name}`
        const childLstat = await fs.lstat(childRel)
        if (childLstat?.type === 'symlink') {
          throw new AtlasError('path_outside_map', `拒绝符号链接笔记文件：${childRel}`)
        }
        if (!childLstat || childLstat.type !== 'file') continue

        const nodeId = entry.name.replace(/\.md$/i, '')
        if (!NODE_ID_PATTERN.test(nodeId)) {
          throw new AtlasError('invalid_data', `notesDir 文件名对应的节点 ID 非法：${entry.name}`)
        }
        const keyLower = nodeId.toLowerCase()
        if (Object.hasOwn(notes, nodeId) || seenLower.has(keyLower)) {
          throw new AtlasError('invalid_data', `notesDir 存在重复节点笔记：${nodeId}`)
        }
        seenLower.add(keyLower)

        await fs.resolveContained(childRel, relativePath, {
          message: `笔记文件越过 notesDir 边界：${childRel}`,
        })
        if (childLstat.size !== undefined && childLstat.size > MAX_NOTE_FILE_BYTES) {
          throw new AtlasError('resource_too_large', `节点笔记 ${entry.name} 超过 4 MiB 上限`)
        }
        const record = await fs.readText(childRel, { maxBytes: MAX_NOTE_FILE_BYTES })
        if (!record) continue
        const content = record.text.replace(/^\uFEFF/, '')
        const byteLen = Buffer.byteLength(content, 'utf8')
        if (byteLen > MAX_NOTE_FILE_BYTES) {
          throw new AtlasError('resource_too_large', `节点笔记 ${entry.name} 超过 4 MiB 上限`)
        }
        if (content.trim().length === 0) {
          throw new AtlasError(
            'invalid_data',
            `笔记文件为空或仅含空白，禁止空文件（如需清空节点正文请改用 removeNoteIds）：${childRel}`,
            [{ path: childRel, code: 'empty_note_file', message: '笔记文件为空或仅含空白' }],
          )
        }
        totalBytes += byteLen
        if (totalBytes > MAX_NOTES_DIR_TOTAL_BYTES) {
          throw new AtlasError('resource_too_large', 'notesDir 笔记总大小超过 48 MiB 上限')
        }
        notes[nodeId] = content
      }

      return { notes, draftDir, notesDir: relativePath }
    },
  }

  async function purgeVerifiedFiles(
    mapId: string,
    files: readonly { path: string; version: string }[],
    signal?: AbortSignal,
  ): Promise<void> {
    const mapDir = mapPath(mapId, '.')
    await assertDataRoot()
    await fs.resolveContained(mapDir, DATA_ROOT, {
      message: '删除目标越过工作区',
    })

    const verifyOne = async (file: { path: string; version: string }) => {
      const relative = mapPath(mapId, file.path)
      await fs.resolveContained(relative, mapDir, {
        message: '删除目标越过地图边界',
      })
      const entry = await fs.lstat(relative)
      if (entry && entry.type !== 'file') {
        throw new AtlasError('path_outside_map', '拒绝删除符号链接或非普通文件')
      }
      const info = await fs.stat(relative)
      if (info && info.version !== file.version) {
        throw new AtlasError('version_conflict', `文件已变化，未覆盖：${file.path}`)
      }
      return { relative, exists: Boolean(info), version: info?.version }
    }

    // 先复核所有仍存在的文件，避免已知冲突下开始不可逆操作。
    for (const file of files) await verifyOne(file)
    for (const file of files) {
      signal?.throwIfAborted()
      const checked = await verifyOne(file)
      if (checked.exists && checked.version) {
        await fs.removeIfMatch(checked.relative, checked.version)
      }
    }
  }

  return {
    fs,
    workspaceKey: fs.workspaceKey,
    mapPort,
    drafts,
    library,
    transactionPort,
    readSnapshotWithMeta: (mapId, allowResourceErrors, options) =>
      readSnapshotWithMeta(mapPort, mapId, allowResourceErrors, options),
    readSnapshot: (mapId, allowResourceErrors, options) =>
      readSnapshot(mapPort, mapId, allowResourceErrors, options),
    readNodeResources: (mapId, nodeIds) => readNodeResources(mapPort, mapId, nodeIds),
    listMapHeaders: (excluded, retired) => listMapHeaders(mapPort, excluded, retired),
    purgeVerifiedFiles,
  }
}
