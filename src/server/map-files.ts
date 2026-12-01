import { validateImage, imageUrl } from '../shared/image-resource.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { posix } from 'node:path'
import { collectLocalImageHrefs } from '../shared/note-markdown.ts'
import { digest, fingerprint } from '../shared/fingerprint.ts'
import { validateMap } from '../shared/validate-map.ts'
import { validateLayout } from '../shared/validate-layout.ts'
import { normalizeNotePathKey } from '../shared/workspace-path.ts'
import type {
  MapSnapshot,
  MapListing,
  ReadFile,
  Diagnostic,
  MapLayout,
} from '../shared/map-types.ts'

export const DATA_ROOT = 'dsh-knowledge-maps'
export const DRAFTS_DIR = '.drafts'
export class AtlasError extends Error {
  code: string
  diagnostics: Diagnostic[]
  constructor(code: string, message: string, diagnostics: Diagnostic[] = []) {
    super(message)
    this.code = code
    this.diagnostics = diagnostics
  }
}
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
  writeLayout(
    mapId: string,
    text: string,
    expectedVersion?: string,
  ): Promise<void>
}
export const errorCode = (e: unknown) =>
  typeof e === 'object' && e !== null && 'code' in e
    ? String(e.code)
    : e instanceof SyntaxError || (e instanceof Error && e.name === 'ZodError')
      ? 'invalid_data'
      : 'storage_failure'
export const isNotFoundError = (e: unknown): boolean => {
  const code = errorCode(e)
  if (['workspace-file/not-found', 'FS_NOT_FOUND', 'ENOENT'].includes(code)) return true
  const msg = e instanceof Error ? e.message : String(e)
  return /ENOENT|workspace-file\/not-found|FS_NOT_FOUND/i.test(msg)
}
export function localPath(path: string): string {
  const raw = path.replaceAll('\\', '/')
  if (
    !raw ||
    raw.includes('\0') ||
    raw.startsWith('/') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)
  )
    throw new AtlasError('path_outside_map', `拒绝非相对路径：${path}`)
  const normalized = posix.normalize(raw)
  if (normalized === '..' || normalized.startsWith('../'))
    throw new AtlasError('path_outside_map', `路径越界：${path}`)
  return normalized
}
export function mapPath(id: string, path: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id))
    throw new AtlasError('invalid_data', '地图身份非法')
  return `${DATA_ROOT}/${id}/${localPath(path)}`
}
export function createHostFiles(
  ctx: Context,
  scope: WorkspaceFileScope,
  signal: AbortSignal,
  policy?: SandboxExecutionPolicy,
): MapFilePort {
  const anchorCache = new Map<string, Promise<FsTarget>>()
  const resolveAnchor = (cacheKey: string, loader: () => Promise<FsTarget>) => {
    let pending = anchorCache.get(cacheKey)
    if (!pending) {
      pending = loader().catch((err) => {
        anchorCache.delete(cacheKey)
        throw err
      })
      anchorCache.set(cacheKey, pending)
    }
    return pending
  }
  const resolveRoot = () =>
    resolveAnchor('root', () => ctx.fs.resolve(scope.workspaceRoot, { signal }))
  const resolveData = () =>
    resolveAnchor('data', () =>
      ctx.fs.resolve(DATA_ROOT, { cwd: scope.workspaceRoot, signal }),
    )
  const resolveMapDir = (mapId: string) =>
    resolveAnchor(`map:${mapId}`, () =>
      ctx.fs.resolve(`${DATA_ROOT}/${mapId}`, {
        cwd: scope.workspaceRoot,
        signal,
      }),
    )
  const resolveAssetsDir = (mapId: string) =>
    resolveAnchor(`assets:${mapId}`, () =>
      ctx.fs.resolve(`${DATA_ROOT}/${mapId}/assets`, {
        cwd: scope.workspaceRoot,
        signal,
      }),
    )
  async function boundary(
    path: string,
    mapId: string,
    assetsOnly = false,
  ): Promise<FsTarget> {
    const [root, data, map, target] = await Promise.all([
      resolveRoot(),
      resolveData(),
      resolveMapDir(mapId),
      ctx.fs.resolve(path, {
        cwd: scope.workspaceRoot,
        signal,
      }),
    ])
    if (
      !ctx.fs.contains(root, data) ||
      !ctx.fs.contains(data, map) ||
      !ctx.fs.contains(map, target) ||
      target.targetKey === map.targetKey
    )
      throw new AtlasError('path_outside_map', `真实路径越过地图边界：${path}`)
    if (assetsOnly) {
      const assets = await resolveAssetsDir(mapId)
      if (!ctx.fs.contains(map, assets) || !ctx.fs.contains(assets, target))
        throw new AtlasError('path_outside_map', `资源不在本图 assets：${path}`)
    }
    return target
  }
  return {
    workspaceKey: scope.workspaceRoot,
    async read(path, mapId, assetsOnly) {
      const target = await boundary(path, mapId, assetsOnly)
      const chunks: Uint8Array[] = []
      let version: string | undefined
      let offset = 0
      while (true) {
        const page = await ctx.workspaceFiles.readBytes(
          scope,
          path,
          { range: { offset, length: 1024 * 1024 } },
          signal,
        )
        if (version !== undefined && version !== page.version)
          throw new AtlasError('version_conflict', `${path} 在读取中发生变化`)
        version = page.version
        chunks.push(page.data)
        offset += page.data.length
        if (offset > 64 * 1024 * 1024)
          throw new AtlasError(
            'too_large',
            `${path} 超过插件单文件 64 MiB 上限`,
          )
        if (page.eof) break
        if (page.data.length === 0)
          throw new AtlasError('storage_failure', `${path} 分页读取没有前进`)
      }
      const bytes = new Uint8Array(offset)
      let cursor = 0
      for (const chunk of chunks) {
        bytes.set(chunk, cursor)
        cursor += chunk.length
      }
      const after = await ctx.workspaceFiles.stat(scope, path, signal)
      if (
        after.version !== version ||
        (await boundary(path, mapId, assetsOnly)).targetKey !== target.targetKey
      )
        throw new AtlasError(
          'version_conflict',
          `${path} 读取期间身份或版本变化`,
        )
      return {
        bytes,
        version: after.version,
        identity: String(target.targetKey),
      }
    },
    async verify(path, mapId, assetsOnly) {
      const target = await boundary(path, mapId, assetsOnly)
      const info = await ctx.workspaceFiles.stat(scope, path, signal)
      return { version: info.version, identity: String(target.targetKey) }
    },
    async absent(path) {
      const id = path.split('/')[1]
      if (id) await boundary(path, id)
      try {
        await ctx.workspaceFiles.stat(scope, path, signal)
        return false
      } catch (e) {
        if (isNotFoundError(e)) return true
        throw e
      }
    },
    async list() {
      try {
        const root = await ctx.fs.resolve(scope.workspaceRoot, { signal })
        const data = await ctx.fs.resolve(DATA_ROOT, {
          cwd: scope.workspaceRoot,
          signal,
        })
        if (!ctx.fs.contains(root, data))
          throw new AtlasError('path_outside_map', '地图数据目录越过工作区')
        if (typeof ctx.fs.listDir === 'function') {
          const entries = await ctx.fs.listDir(data, signal)
          return entries
            .filter((e) => e.type === 'directory' && e.name !== DRAFTS_DIR)
            .map((e) => e.name)
        }
        const listing = await ctx.workspaceFiles.list(scope, DATA_ROOT, signal)
        if (listing.truncated)
          throw new AtlasError(
            'too_large',
            '地图目录列举被宿主截断，请减少目录数量后重试',
          )
        return listing.entries
          .filter((e) => e.type === 'directory' && e.name !== DRAFTS_DIR)
          .map((e) => e.name)
      } catch (e) {
        if (isNotFoundError(e)) return []
        throw e
      }
    },
    async listEntries(id, relative) {
      // boundary要求文件目标；用目录内固定哨兵验证真实目录归属，不读取/创建哨兵。
      const path = mapPath(id, relative)
      await boundary(`${path}/.boundary`, id)
      const entry = await ctx.fs.lstat(path, { cwd: scope.workspaceRoot }, signal)
      if (!entry || entry.type !== 'directory') throw new AtlasError('invalid_data', '占位目录必须为普通目录')
      let rawEntries: readonly { name: string; type: string }[]
      if (typeof ctx.fs.listDir === 'function') {
        const target = await ctx.fs.resolve(path, { cwd: scope.workspaceRoot, signal })
        rawEntries = (await ctx.fs.listDir(target, signal)).map((e) => ({ name: e.name, type: e.type }))
      } else {
        const listing = await ctx.workspaceFiles.list(scope, path, signal)
        if (listing.truncated) throw new AtlasError('too_large', '占位目录列举被截断，保留原资料')
        rawEntries = listing.entries
      }
      for (const child of rawEntries) {
        const info = await ctx.fs.lstat(`${path}/${child.name}`, { cwd: scope.workspaceRoot }, signal)
        if (!info || info.type !== child.type) throw new AtlasError('version_conflict', '占位目录含链接或读取期间发生变化')
      }
      return rawEntries
    },
    async writeLayout(id, text, expectedVersion) {
      const path = mapPath(id, 'layout.json')
      const target = await boundary(path, id)
      const entry = await ctx.fs.lstat(
        path,
        { cwd: scope.workspaceRoot },
        signal,
      )
      if (entry && entry.type !== 'file')
        throw new AtlasError('path_outside_map', '布局目标必须是普通文件')
      const info = await ctx.fs.stat(target, signal)
      if ((info?.version ?? undefined) !== expectedVersion)
        throw new AtlasError('version_conflict', '布局文件已变化')
      await ctx.fs.writeText(
        target,
        text,
        info
          ? { kind: 'replaceIfVersion', version: info.version as FsVersion }
          : { kind: 'createIfAbsent' },
        signal,
        policy,
      )
    },
  }
}

const decode = (bytes: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true }).decode(bytes)

// 只识别插件可证明归属的创建占位；未知文件、成功结果、活动/恢复记录均不隐藏。
export async function inspectCreatePlaceholder(port: MapFilePort, id: string, cleanupLock?: string) {
  if (!port.listEntries || !await port.absent(mapPath(id, 'map.json'))) return undefined
  const root = await port.listEntries(id, '.')
  if (!root.some(e => e.name === '.transactions' && e.type === 'directory')) return undefined
  if (root.some(e => e.name !== '.transactions' && !(e.name === 'notes' && e.type === 'directory'))) return undefined
  if (root.some(e => e.name === 'notes') && (await port.listEntries(id, 'notes')).length) return undefined
  const transactions = await port.listEntries(id, '.transactions')
  const operations = transactions.filter(e => e.type === 'directory' && /^[A-Za-z0-9_-]+$/.test(e.name))
  const discarded = transactions.some(e => e.name === 'discarded-create.json' && e.type === 'file')
  if (operations.length !== 1 || transactions.length !== operations.length + (cleanupLock ? 1 : 0) + (discarded ? 1 : 0)) return undefined
  if (cleanupLock) {
    if (!transactions.some(e => e.name === 'active.json' && e.type === 'file')) return undefined
    if (decode((await port.read(mapPath(id, '.transactions/active.json'), id)).bytes) !== cleanupLock) return undefined
  }
  const operationId = operations[0].name
  const expectedId = 'map-' + (await digest(new TextEncoder().encode(JSON.stringify({operationId})))).slice(0, 32)
  if (id !== expectedId) return undefined
  const prefix = `.transactions/${operationId}`
  const entries = await port.listEntries(id, prefix)
  if (!entries.length && !discarded || entries.some(e => e.type !== 'file' || !['reservation.json', 'failed.json'].includes(e.name))) return undefined
  let request: string | undefined
  let state: 'reserved' | 'failed' | 'cleanup_pending' | 'discarded' = 'reserved'
  if (discarded) {
    const record = JSON.parse(decode((await port.read(mapPath(id, '.transactions/discarded-create.json'), id)).bytes))
    if (!record || record.kind !== 'discarded_create' || record.mapId !== id || record.operationId !== operationId || typeof record.request !== 'string' || !/^[a-f0-9]{64}$/.test(record.request)) return undefined
    request = record.request
  }
  for (const entry of entries) {
    const raw = decode((await port.read(mapPath(id, `${prefix}/${entry.name}`), id)).bytes)
    let value = raw
    if (entry.name === 'failed.json') {
      const failure = JSON.parse(raw)
      if (!failure || failure.kind !== 'failed_create' || failure.operationId !== operationId || typeof failure.code !== 'string') return undefined
      value = failure.request
      state = 'failed'
    }
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value) || request !== undefined && request !== value) return undefined
    request = value
  }
  // 中断在“写失败记录→删占位”之间时，不能声称占位已释放。
  if (entries.some(e => e.name === 'reservation.json')) state = 'reserved'
  if (discarded) state = entries.length ? 'cleanup_pending' : 'discarded'
  if (!await port.absent(mapPath(id, 'map.json')) || !await port.absent(mapPath(id, '.transactions/purge.json'))) return undefined
  if (!cleanupLock && !await port.absent(mapPath(id, '.transactions/active.json'))) return undefined
  return { mapId: id, operationId, request: request!, state }
}

async function listedPlaceholder(port: MapFilePort, id: string) {
  try { return await inspectCreatePlaceholder(port, id) } catch { return undefined }
}
const MAX_RESOURCE_BYTES = 20 * 1024 * 1024
const IMAGE_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

export function resolveNoteAssetPath(noteRelPath: string, href: string): string {
  const clean = decodeURIComponent(href.split(/[?#]/)[0])
  const relative = localPath(posix.join(posix.dirname(noteRelPath), clean))
  if (!relative.startsWith('assets/'))
    throw new AtlasError('path_outside_map', `本地资源必须位于 assets：${href}`)
  return relative
}

export async function resolveImageAsset(
  bytes: Uint8Array,
  relative: string,
  href: string,
  includeUrl: boolean,
): Promise<{ byteLength: number; url?: string }> {
  if (relative.endsWith('.image.json')) {
    const image = await validateImage(JSON.parse(decode(bytes)))
    if (relative !== `assets/${image.id}.image.json`)
      throw new AtlasError('invalid_data', '图片身份与路径不符')
    if (bytes.byteLength > MAX_RESOURCE_BYTES)
      throw new AtlasError('resource_too_large', `单张图片资源超过 20 MiB 上限：${href}`)
    return { byteLength: bytes.byteLength, url: includeUrl ? imageUrl(image) : undefined }
  }
  const mime = IMAGE_MIME_TYPES[posix.extname(relative).slice(1).toLowerCase()]
  if (!mime)
    throw new AtlasError(
      'invalid_data',
      `资源类型不受支持：${href}；仅支持 png/jpg/jpeg/gif/webp`,
    )
  if (bytes.byteLength > MAX_RESOURCE_BYTES)
    throw new AtlasError('resource_too_large', `单张图片资源超过 20 MiB 上限：${href}`)
  return {
    byteLength: bytes.byteLength,
    url: includeUrl ? `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` : undefined,
  }
}

export const SNAPSHOT_CONCURRENCY = 8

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
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, run),
  )
  if (hasError) throw firstError
}

export interface SnapshotWithMeta {
  snapshot: MapSnapshot
  identities: Map<string, string>
  layoutAbsent: boolean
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
  const structure = validateMap(
    JSON.parse(decode(mapEntry.record.bytes)),
    mapId,
  )
  if (!structure.ok)
    throw new AtlasError(
      'invalid_data',
      '地图结构校验失败',
      structure.diagnostics,
    )
  const map = structure.value
  // 正在进行或尚未恢复的受控提交不作为正常地图开放。
  const [activeAbsent, purgeAbsent, layoutAbsent] = await Promise.all([
    port.absent(mapPath(mapId, '.transactions/active.json')),
    port.absent(mapPath(mapId, '.transactions/purge.json')),
    port.absent(mapPath(mapId, 'layout.json')),
  ])
  if (!activeAbsent)
    throw new AtlasError(
      'recovery_required',
      '地图存在活动或待恢复操作，暂不开放',
    )
  if (!purgeAbsent)
    throw new AtlasError('purge_pending', '地图正在永久删除或已删除；请在回收站重试未完成的删除')
  let layoutInput: unknown = undefined
  if (!layoutAbsent) {
    const layoutEntry = await fetchFile('layout.json')
    recordFile(layoutEntry.path)
    layoutInput = JSON.parse(decode(layoutEntry.record.bytes))
  }
  const layout = validateLayout(layoutInput, map)
  if (!layout.ok)
    throw new AtlasError(
      'invalid_layout',
      '布局文件校验失败',
      layout.diagnostics,
    )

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
    if (notePathKeys.has(pathKey))
      throw new AtlasError('invalid_data', `不同节点引用了同一笔记路径：${path}`)
    notePathKeys.add(pathKey)
    if (
      !/\.md$/i.test(path) ||
      /(^|\/)(exports|\.transactions)(\/|$)/.test(path)
    )
      throw new AtlasError(
        'invalid_data',
        `${node.id} 的 notePath 必须是地图内 Markdown 文件`,
      )
    noteTargets.push({ nodeIndex: i, nodeId: node.id, path })
  }

  // 有界并发读取全部节点 Markdown 文件，按确定性顺序校验身份与提取资源引用。
  const noteResults = new Array<{ path: string; fullPath: string; record: FileRecord; text: string } | undefined>(
    noteTargets.length,
  )
  await runBounded(noteTargets, SNAPSHOT_CONCURRENCY, async (item, index) => {
    const fetched = await fetchFile(item.path)
    noteResults[index] = {
      path: item.path,
      fullPath: fetched.path,
      record: fetched.record,
      text: decode(fetched.record.bytes),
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
    if (noteIdentities.has(loaded.record.identity))
      throw new AtlasError(
        'invalid_data',
        `不同节点引用了同一笔记文件：${target.path}`,
      )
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

  // 有界并发读取全部去重后的本地图片资产，保留错误供确定性顺序处理。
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

  // 按 map.nodes 与 href 原始确定性顺序组装 files、resources 与 diagnostics。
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
          if (totalResourceBytes > MAX_RESOURCE_BYTES)
            throw new AtlasError('resource_too_large', `单图内联图片资源超过 20 MiB 上限：${ref.href}`)
          if (resolved.url) resources[`${ref.nodeId}:${ref.href}`] = resolved.url
        }
      } catch (e) {
        if (
          !allowResourceErrors ||
          !(
            isNotFoundError(e) ||
            ['invalid_data', 'invalid_image', 'too_large', 'resource_too_large'].includes(errorCode(e))
          )
        )
          throw e
        resourceErrors.push({
          path: `${ref.nodeId}:${ref.href}`,
          code: errorCode(e) === 'resource_too_large' ? 'resource_too_large' : 'resource_unavailable',
          message: String(e),
        })
      }
    }
  }

  // 复核整个实际读集，拒绝混合版本；port.verify 存在时全文件采用并发轻量 stat 复核，否则回退完整复读。
  if (port.verify) {
    const verify = port.verify
    await runBounded(files, SNAPSHOT_CONCURRENCY, async (file) => {
      const isAsset = file.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`)
      const checked = await verify(file.path, mapId, isAsset)
      if (
        checked.version !== file.version ||
        checked.identity !== records.get(file.path)?.identity
      )
        throw new AtlasError('version_conflict', `${file.path} 加载期间已变化`)
    })
  } else {
    for (const file of files) {
      const isAsset = file.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`)
      const again = await port.read(file.path, mapId, isAsset)
      if (
        again.version !== file.version ||
        (await digest(again.bytes)) !== file.digest ||
        again.identity !== records.get(file.path)?.identity
      )
        throw new AtlasError('version_conflict', `${file.path} 加载期间已变化`)
    }
  }

  const [layoutStillAbsent, activeStillAbsent] = await Promise.all([
    layoutAbsent ? port.absent(mapPath(mapId, 'layout.json')) : Promise.resolve(true),
    port.absent(mapPath(mapId, '.transactions/active.json')),
  ])
  if (layoutAbsent && !layoutStillAbsent)
    throw new AtlasError('version_conflict', '加载期间新增了布局')
  if (!activeStillAbsent)
    throw new AtlasError('recovery_required', '读取期间地图开始提交')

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
    if (!(await port.absent(mapPath(mapId, '.transactions/active.json'))))
      throw new AtlasError('recovery_required', '地图存在活动或待恢复操作，暂不开放')
    if (!(await port.absent(mapPath(mapId, '.transactions/purge.json'))))
      throw new AtlasError('purge_pending', '地图正在永久删除或已删除；请在回收站重试未完成的删除')
  }
  await assertClean()
  const mapRecord = await port.read(mapPath(mapId, 'map.json'), mapId)
  const structure = validateMap(JSON.parse(decode(mapRecord.bytes)), mapId)
  if (!structure.ok)
    throw new AtlasError('invalid_data', '地图结构校验失败', structure.diagnostics)
  const map = structure.value
  const targetSet = nodeIds?.length ? new Set(nodeIds) : undefined
  const targetNodes = targetSet ? map.nodes.filter(node => targetSet.has(node.id)) : map.nodes
  const cachedAssets = new Map<string, FileRecord>()
  const resources: Record<string, string> = Object.create(null)
  const diagnostics: Diagnostic[] = []
  let totalResourceBytes = 0
  for (const node of targetNodes) {
    if (!node.notePath) continue
    const path = localPath(node.notePath)
    if (!/\.md$/i.test(path) || /(^|\/)(exports|\.transactions)(\/|$)/.test(path))
      throw new AtlasError('invalid_data', `${node.id} 的 notePath 必须是地图内 Markdown 文件`)
    const noteRecord = await port.read(mapPath(mapId, path), mapId)
    const text = decode(noteRecord.bytes)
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
        if (totalResourceBytes > MAX_RESOURCE_BYTES)
          throw new AtlasError('resource_too_large', `单次按需加载图片资源超过 20 MiB 上限：${href}`)
        if (resolved.url) resources[`${node.id}:${href}`] = resolved.url
      } catch (e) {
        if (!(isNotFoundError(e) || ['invalid_data', 'invalid_image', 'too_large', 'resource_too_large'].includes(errorCode(e)))) throw e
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
async function hasOnlyEmptySubdirs(port: MapFilePort, id: string, rel: string, depth = 0): Promise<boolean> {
  if (!port.listEntries || depth > 8) return false
  const entries = await port.listEntries(id, rel)
  for (const entry of entries) {
    if (entry.type !== 'directory') return false
    const nextRel = rel === '.' ? entry.name : `${rel}/${entry.name}`
    if (!await hasOnlyEmptySubdirs(port, id, nextRel, depth + 1)) return false
  }
  return true
}

export async function isCompactedEmptyDir(port: MapFilePort, id: string): Promise<boolean> {
  if (
    !await port.absent(mapPath(id, 'map.json')) ||
    !await port.absent(mapPath(id, '.transactions/active.json')) ||
    !await port.absent(mapPath(id, '.transactions/purge.json')) ||
    !await port.absent(mapPath(id, '.transactions/discarded-create.json'))
  ) return false
  if (!port.listEntries) return true
  const root = await port.listEntries(id, '.')
  for (const entry of root) {
    if (entry.type !== 'directory') return false
    if (!['.transactions', 'notes', 'assets'].includes(entry.name)) return false
    if (!await hasOnlyEmptySubdirs(port, id, entry.name)) return false
  }
  return true
}

// 管理目录只校验结构和活动标记；正文、资源及布局留到打开目标地图时完整加载。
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
  const ids = allIds.filter(id => !excluded.has(id))
  const entries: (MapListing['maps'][number] | Diagnostic | undefined)[] = new Array(ids.length)
  const incompleteCreates: NonNullable<MapListing['incompleteCreates']> = []
  let next = 0
  const worker = async () => {
    while (next < ids.length) {
      const index = next++; const id = ids[index]
      try {
        const placeholder = await listedPlaceholder(port, id)
        if (placeholder) {
          if (placeholder.state === 'discarded') {
            if (!retired.has(id)) retiredCount++
          } else {
            incompleteCreates.push({mapId:id,operationId:placeholder.operationId,state:placeholder.state})
          }
          continue
        }
        if (retired.has(id) && await isCompactedEmptyDir(port, id)) continue
        const inactive = async () => {
          if (!await port.absent(mapPath(id, '.transactions/active.json'))) throw new AtlasError('recovery_required', '地图正在提交或待恢复')
          if (!await port.absent(mapPath(id, '.transactions/purge.json'))) {
            if (!retired.has(id)) retiredCount++
            throw new AtlasError('purge_pending', '地图正在永久删除或已删除')
          }
        }
        await inactive()
        const record = await port.read(mapPath(id, 'map.json'), id)
        const checked = validateMap(JSON.parse(decode(record.bytes)), id)
        if (!checked.ok) throw new AtlasError('invalid_data', '地图结构校验失败', checked.diagnostics)
        await inactive()
        entries[index] = { id, title: checked.value.title }
      } catch (e) {
        entries[index] = { path: `${DATA_ROOT}/${id}`, code: errorCode(e), message: e instanceof Error ? e.message : String(e) }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker))
  return {
    maps: entries.filter((entry): entry is MapListing['maps'][number] => !!entry && 'id' in entry),
    diagnostics: entries.filter((entry): entry is Diagnostic => !!entry && 'path' in entry),
    incompleteCreates: incompleteCreates.sort((a,b) => a.mapId.localeCompare(b.mapId)),
    capacity: { directoryCount, retiredCount, warningThreshold: 500 },
  }
}
export async function listMaps(port: MapFilePort, retired: ReadonlySet<string> = new Set()): Promise<MapListing> {
  const allIds = (await port.list()).filter((id) => id !== DRAFTS_DIR)
  let retiredCount = 0
  const result: MapListing = {
    maps: [],
    diagnostics: [],
    incompleteCreates: [],
    capacity: { directoryCount: allIds.length, retiredCount: 0, warningThreshold: 500 },
  }
  for (const id of allIds) {
    if (retired.has(id)) retiredCount++
    try {
      const placeholder = await listedPlaceholder(port, id)
      if (placeholder) {
        if (placeholder.state === 'discarded') {
          if (!retired.has(id)) retiredCount++
        } else {
          result.incompleteCreates!.push({mapId:id,operationId:placeholder.operationId,state:placeholder.state})
        }
        continue
      }
      if (retired.has(id) && await isCompactedEmptyDir(port, id)) continue
      const snap = await readSnapshot(port, id)
      result.maps.push({ id, title: snap.map.title })
    } catch (e) {
      if (!retired.has(id) && !await port.absent(mapPath(id, '.transactions/purge.json'))) retiredCount++
      result.diagnostics.push({
        path: `${DATA_ROOT}/${id}`,
        code: errorCode(e),
        message: e instanceof Error ? e.message : String(e),
      })
    }
  }
  result.capacity!.retiredCount = retiredCount
  return result
}
export async function saveLayout(
  port: MapFilePort,
  mapId: string,
  expectedFingerprint: string,
  layout: MapLayout,
  allowManual = false,
  options?: { omitResources?: boolean },
): Promise<MapSnapshot> {
  const current = await readSnapshot(port, mapId, false, { omitResources: true })
  if (current.fingerprint !== expectedFingerprint)
    throw new AtlasError('version_conflict', '内容已变化，请刷新后重试保存布局')
  const validated = validateLayout(layout, current.map)
  if (!validated.ok)
    throw new AtlasError(
      'invalid_layout',
      '拒绝保存无效布局',
      validated.diagnostics,
    )
  if (
    layout.views.length !== current.map.views.length ||
    current.map.views.some((v) => {
      const positioned = layout.views.find((p) => p.viewId === v.id)
      return (
        !positioned ||
        positioned.nodes.length !== v.occurrences.length ||
        positioned.groups.length !== v.groups.length ||
        positioned.nodes.some(
          (n) => !v.occurrences.some((o) => o.nodeId === n.nodeId),
        ) ||
        positioned.groups.some(
          (g) => !v.groups.some((item) => item.id === g.groupId),
        )
      )
    })
  )
    throw new AtlasError(
      'invalid_layout',
      '保存的布局必须与当前视图、出现位置和分组一一对应',
    )
  for (const view of allowManual ? [] : current.layout?.views ?? [])
    for (const node of view.nodes) {
      const next = layout.views
        .find((v) => v.viewId === view.viewId)
        ?.nodes.find((n) => n.nodeId === node.nodeId)
      if (
        next &&
        (next.x !== node.x ||
          next.y !== node.y ||
          next.width !== node.width ||
          next.manual !== node.manual)
      )
        throw new AtlasError(
          'invalid_layout',
          '首期补位不能改动已有节点的位置、宽度或手动标记',
        )
    }
  await port.writeLayout(
    mapId,
    `${JSON.stringify(layout, null, 2)}\n`,
    current.files.find((f) => f.path === mapPath(mapId, 'layout.json'))
      ?.version,
  )
  return readSnapshot(port, mapId, false, options)
}
