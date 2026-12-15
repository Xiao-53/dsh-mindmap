import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { canonicalJson, digest, fingerprint } from '../shared/fingerprint.ts'
import { imageAssetSchema, validateImage } from '../shared/image-resource.ts'
import { migrateLegacyLayout, planLegacyMapMigration } from '../shared/legacy-migrate.ts'
import { prunePurgedFromOrders } from '../shared/library-order.ts'
import type { LibraryState, MapLibrary } from '../shared/library.ts'
import type {
  Diagnostic,
  KnowledgeMap,
  MapLayout,
  MapListing,
  MapSnapshot,
  ReadFile,
  RecoverMapResult,
} from '../shared/map-types.ts'
import { collectLocalImageHrefs, manualPlotDelta } from '../shared/note-markdown.ts'
import { isValidNormalizedPlot } from '../shared/note-visual.ts'
import { layoutSchema, validateLayout } from '../shared/validate-layout.ts'
import { idSchema, validateMap } from '../shared/validate-map.ts'
import { normalizeNotePathKey, workspaceComparisonKey } from '../shared/workspace-path.ts'
import {
  SNAPSHOT_CONCURRENCY,
  createAtlasStorage,
  inspectCreatePlaceholder,
  listMapHeaders,
  readNodeResources,
  readSnapshot,
  readSnapshotWithMeta,
  resolveImageAsset,
  resolveNoteAssetPath,
  runBounded,
  type AtlasStorage,
  type MapFilePort,
} from './atlas-storage.ts'
import { createDshWorkspaceFs } from './dsh-fs-adapter.ts'
import { serializeMap } from './map-queue.ts'
import { CommitError, Transactions, type Mutation, type TransactionPort } from './transaction.ts'
import {
  AtlasError,
  DATA_ROOT,
  errorCode,
  isAlreadyExistsError,
  isNotFoundError,
  localPath,
  mapPath,
} from './workspace-fs.ts'

export const editSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('details'),
    nodeId: idSchema,
    title: z.string().trim().min(1),
    summary: z.string(),
    markdown: z.string(),
    images: z.array(imageAssetSchema),
  }),
  z.strictObject({
    kind: z.literal('layout'),
    viewId: idSchema,
    layout: layoutSchema.shape.views.element,
  }),
])
export type Edit = z.infer<typeof editSchema>

export const commitEditSchema = z.strictObject({
  op: z.literal('commitEdit'),
  mapId: idSchema,
  expectedWorkspaceKey: z.string().min(1),
  expectedFingerprint: z.string().min(1),
  operationId: idSchema,
  removedPlots: z.array(idSchema).max(256).optional(),
  omitResources: z.boolean().optional(),
  edit: editSchema,
})
export type EditRequest = z.infer<typeof commitEditSchema>

export const editStatusSchema = z.strictObject({
  op: z.literal('editStatus'),
  mapId: idSchema,
  expectedWorkspaceKey: z.string().min(1),
  operationId: idSchema,
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  omitResources: z.boolean().optional(),
})
export type EditStatusRequest = z.infer<typeof editStatusSchema>

export const migrateLegacySchema = z.strictObject({
  op: z.literal('migrateLegacy'),
  mapId: idSchema,
  expectedWorkspaceKey: z.string().min(1),
  expectedFingerprint: z.string().min(1),
  operationId: idSchema,
  omitResources: z.boolean().optional(),
})
export type MigrateLegacyRequest = z.infer<typeof migrateLegacySchema>

export const recoverMapSchema = z.strictObject({
  op: z.literal('recoverMap'),
  mapId: idSchema,
  expectedWorkspaceKey: z.string().min(1),
  mode: z.enum(['safe', 'force_unlock']).optional(),
  omitResources: z.boolean().optional(),
})
export type RecoverMapRequest = z.infer<typeof recoverMapSchema>

export type EditStatusResult = {
  state: 'committed' | 'absent'
  snapshot: MapSnapshot
  committedFingerprint?: string
}

export interface VerifiedSnapshotEntry {
  key: string
  snapshot: MapSnapshot
  identities: Map<string, string>
  layoutAbsent: boolean
}

export interface MemoryReceiptEntry {
  key: string
  requestDigest: string
  committedFingerprint: string
  createdAt: number
}

type PlotChanges = {
  operationId: string
  request: string
  removed: [string, string][]
  restored: string[]
}

type EditMemory = {
  fingerprint: string
  paths: Map<string, string>
  plots: Map<string, string>
  pending?: PlotChanges
}

const MAX_NOTE_PATHS = 128
const MAX_VERIFIED_SNAPSHOTS = 16
const MAX_MEMORY_RECEIPTS = 256
const ACTIVE_LOCK = '.transactions/active.json'
const PURGE_MANIFEST = '.transactions/purge.json'

const purgeManifestSchema = z.strictObject({
  mapId: z.string(),
  state: z.enum(['deleting', 'completed']),
  files: z
    .array(z.strictObject({ path: z.string(), version: z.string().min(1) }))
    .min(1)
    .refine(
      (files) =>
        files.some((file) => file.path === 'map.json') &&
        new Set(files.map((file) => file.path)).size === files.length,
      '删除清单必须包含结构文件且路径唯一',
    ),
})

/**
 * Process-scoped cache owned by `MapRepository`.
 * All mutating repository operations automatically update or evict entries here at commit time.
 */
export class MapRepositoryCache {
  private readonly notePaths = new Map<string, EditMemory>()
  private readonly verifiedSnapshots = new Map<string, VerifiedSnapshotEntry>()
  private readonly memoryReceipts = new Map<string, MemoryReceiptEntry>()

  private snapshotKey(workspaceRoot: string, mapId: string) {
    return `${workspaceComparisonKey(workspaceRoot)}\0${mapId}`
  }

  private receiptKey(workspaceRoot: string, mapId: string, operationId: string) {
    return `${workspaceComparisonKey(workspaceRoot)}\0${mapId}\0${operationId}`
  }

  private editMemoryKey(workspaceRoot: string, mapId: string, sessionId: string) {
    return JSON.stringify([workspaceComparisonKey(workspaceRoot), mapId, sessionId])
  }

  storeSnapshot(
    workspaceRoot: string,
    mapId: string,
    snapshot: MapSnapshot,
    identities: Map<string, string>,
    layoutAbsent: boolean,
  ) {
    if (snapshot.writable === false || snapshot.diagnostics?.length || !snapshot.fingerprint) return
    const key = this.snapshotKey(workspaceRoot, mapId)
    const liteSnapshot: MapSnapshot = Object.keys(snapshot.resources).length
      ? { ...snapshot, resources: Object.create(null) }
      : snapshot
    this.verifiedSnapshots.delete(key)
    this.verifiedSnapshots.set(key, {
      key,
      snapshot: liteSnapshot,
      identities: new Map(identities),
      layoutAbsent,
    })
    while (this.verifiedSnapshots.size > MAX_VERIFIED_SNAPSHOTS) {
      this.verifiedSnapshots.delete(this.verifiedSnapshots.keys().next().value!)
    }
  }

  getSnapshotEntry(workspaceRoot: string, mapId: string): VerifiedSnapshotEntry | undefined {
    return this.verifiedSnapshots.get(this.snapshotKey(workspaceRoot, mapId))
  }

  touchSnapshot(workspaceRoot: string, mapId: string, entry: VerifiedSnapshotEntry) {
    const key = this.snapshotKey(workspaceRoot, mapId)
    this.verifiedSnapshots.delete(key)
    this.verifiedSnapshots.set(key, entry)
  }

  deleteSnapshot(workspaceRoot: string, mapId: string) {
    this.verifiedSnapshots.delete(this.snapshotKey(workspaceRoot, mapId))
  }

  recordReceipt(
    workspaceRoot: string,
    mapId: string,
    operationId: string,
    requestDigest: string,
    committedFingerprint: string,
  ) {
    const key = this.receiptKey(workspaceRoot, mapId, operationId)
    this.memoryReceipts.delete(key)
    this.memoryReceipts.set(key, {
      key,
      requestDigest,
      committedFingerprint,
      createdAt: Date.now(),
    })
    while (this.memoryReceipts.size > MAX_MEMORY_RECEIPTS) {
      this.memoryReceipts.delete(this.memoryReceipts.keys().next().value!)
    }
  }

  lookupReceipt(
    workspaceRoot: string,
    mapId: string,
    operationId: string,
    requestDigest: string,
  ): { committedFingerprint: string } | undefined {
    const key = this.receiptKey(workspaceRoot, mapId, operationId)
    const entry = this.memoryReceipts.get(key)
    if (!entry) return undefined
    if (entry.requestDigest !== requestDigest) {
      throw new AtlasError('operation_conflict', '同一operationId不能用于不同请求')
    }
    this.memoryReceipts.delete(key)
    this.memoryReceipts.set(key, entry)
    return { committedFingerprint: entry.committedFingerprint }
  }

  getEditMemory(workspaceRoot: string, mapId: string, sessionId: string): EditMemory | undefined {
    return this.notePaths.get(this.editMemoryKey(workspaceRoot, mapId, sessionId))
  }

  touchEditMemory(workspaceRoot: string, mapId: string, sessionId: string, memory: EditMemory) {
    const key = this.editMemoryKey(workspaceRoot, mapId, sessionId)
    this.notePaths.delete(key)
    this.notePaths.set(key, memory)
    while (this.notePaths.size > MAX_NOTE_PATHS) {
      this.notePaths.delete(this.notePaths.keys().next().value!)
    }
  }

  evictMap(
    workspaceRoot: string,
    mapId: string,
    options?: { includeReceipts?: boolean; includeEditMemory?: boolean },
  ) {
    const wsKey = workspaceComparisonKey(workspaceRoot)
    this.verifiedSnapshots.delete(`${wsKey}\0${mapId}`)
    if (options?.includeReceipts || options?.includeEditMemory) {
      const prefix = `${wsKey}\0${mapId}\0`
      for (const key of [...this.memoryReceipts.keys()]) {
        if (key.startsWith(prefix)) this.memoryReceipts.delete(key)
      }
    }
    if (options?.includeEditMemory) {
      for (const key of [...this.notePaths.keys()]) {
        try {
          const [storedWs, id] = JSON.parse(key) as [string, string]
          if (storedWs === wsKey && id === mapId) this.notePaths.delete(key)
        } catch {
          // ignore malformed key
        }
      }
    }
  }

  hasCachedSnapshot(workspaceRoot: string, mapId: string): boolean {
    return this.verifiedSnapshots.has(this.snapshotKey(workspaceRoot, mapId))
  }

  clear() {
    this.notePaths.clear()
    this.verifiedSnapshots.clear()
    this.memoryReceipts.clear()
  }
}

export const defaultRepositoryCache = new MapRepositoryCache()

function acceptEditMemory(
  memory: EditMemory | undefined,
  operationId: string,
  request: string,
  fingerprintValue: string,
) {
  const pending = memory?.pending
  if (!memory || !pending || pending.operationId !== operationId || pending.request !== request) return
  for (const key of pending.restored) memory.plots.delete(key)
  for (const [key, hash] of pending.removed) {
    memory.plots.delete(key)
    memory.plots.set(key, hash)
  }
  while (memory.plots.size > 256) memory.plots.delete(memory.plots.keys().next().value!)
  memory.pending = undefined
  memory.fingerprint = fingerprintValue
}

export function overlayFiles(
  port: MapFilePort,
  mapId: string,
  files: Map<string, string | null>,
): MapFilePort {
  const prefixLen = mapPath(mapId, 'map.json').length - 'map.json'.length
  const relative = (path: string) => path.slice(prefixLen)
  return {
    ...port,
    verify: port.verify
      ? async (path, id, assetsOnly) => {
          const key = relative(path)
          if (!files.has(key)) return port.verify!(path, id, assetsOnly)
          const text = files.get(key)
          if (text === null) throw new AtlasError('invalid_data', '候选引用已删除文件')
          return { version: 'candidate', identity: path }
        }
      : undefined,
    absent: async (path) =>
      path === mapPath(mapId, ACTIVE_LOCK)
        ? true
        : files.has(relative(path))
          ? files.get(relative(path)) === null
          : port.absent(path),
    read: async (path, id, assetsOnly) => {
      const key = relative(path)
      if (!files.has(key)) return port.read(path, id, assetsOnly)
      const text = files.get(key)
      if (text === null) throw new AtlasError('invalid_data', '候选引用已删除文件')
      return { bytes: new TextEncoder().encode(text), version: 'candidate', identity: path }
    },
  }
}

export async function fileMutations(
  port: TransactionPort,
  files: Map<string, string | null>,
): Promise<Mutation[]> {
  const result: Mutation[] = []
  for (const [path, after] of files) {
    const before = await port.read(path)
    if ((before?.text ?? null) !== after) result.push({ path, before, after })
  }
  return result
}

async function verifySnapshotFiles(
  port: MapFilePort,
  mapId: string,
  files: readonly ReadFile[],
  identities: ReadonlyMap<string, string>,
  skipPaths?: ReadonlySet<string>,
): Promise<boolean> {
  const targets = skipPaths?.size ? files.filter((f) => !skipPaths.has(f.path)) : files
  if (!targets.length) return true
  if (port.verify) {
    const verify = port.verify
    let valid = true
    await runBounded(targets, SNAPSHOT_CONCURRENCY, async (file) => {
      if (!valid) return
      const isAsset = file.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`)
      try {
        const checked = await verify(file.path, mapId, isAsset)
        if (checked.version !== file.version || checked.identity !== identities.get(file.path)) {
          valid = false
        }
      } catch {
        valid = false
      }
    })
    return valid
  }
  for (const file of targets) {
    const isAsset = file.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`)
    try {
      const again = await port.read(file.path, mapId, isAsset)
      if (
        again.version !== file.version ||
        (await digest(again.bytes)) !== file.digest ||
        again.identity !== identities.get(file.path)
      ) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

async function materializeResources(
  port: MapFilePort,
  mapId: string,
  files: readonly ReadFile[],
  omitResources?: boolean,
): Promise<Record<string, string>> {
  if (omitResources) return Object.create(null)
  const hasAssets = files.some((f) => f.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`))
  if (!hasAssets) return Object.create(null)
  const loaded = await readNodeResources(port, mapId)
  if (loaded.diagnostics.length) {
    throw new AtlasError('resource_unavailable', loaded.diagnostics[0].message, loaded.diagnostics)
  }
  return loaded.resources
}

interface CandidatePlan {
  nextMap: KnowledgeMap
  nextLayout: MapLayout | undefined
  nextLayoutAbsent: boolean
  nextNotes: Record<string, string>
  plannedFiles: ReadFile[]
  plannedIdentities: Map<string, string>
}

async function buildCandidatePlan(
  port: MapFilePort,
  mapId: string,
  base: VerifiedSnapshotEntry,
  nextMap: KnowledgeMap,
  nextLayout: MapLayout | undefined,
  nextLayoutAbsent: boolean,
  nextNotes: Record<string, string>,
  overlays: ReadonlyMap<string, string | null>,
): Promise<CandidatePlan> {
  const baseFilesByPath = new Map<string, ReadFile>(base.snapshot.files.map((f) => [f.path, f]))
  const extraFilesByPath = new Map<string, ReadFile>()
  const nextIdentities = new Map<string, string>()
  const plannedFiles: ReadFile[] = []
  const seenPaths = new Set<string>()
  const encoder = new TextEncoder()

  const addFile = async (relative: string, assetsOnly = false) => {
    const fullPath = mapPath(mapId, relative)
    if (seenPaths.has(fullPath)) return
    seenPaths.add(fullPath)
    if (overlays.has(relative)) {
      const text = overlays.get(relative)
      if (text === null) throw new AtlasError('invalid_data', '候选引用已删除文件')
      const bytes = encoder.encode(text!)
      plannedFiles.push({ path: fullPath, version: 'candidate', digest: await digest(bytes) })
      const existingId = base.identities.get(fullPath)
      if (existingId !== undefined) nextIdentities.set(fullPath, existingId)
      return
    }
    const existing = baseFilesByPath.get(fullPath) ?? extraFilesByPath.get(fullPath)
    if (existing) {
      plannedFiles.push(existing)
      const id = base.identities.get(fullPath) ?? nextIdentities.get(fullPath)
      if (id !== undefined) nextIdentities.set(fullPath, id)
      return
    }
    const record = await port.read(fullPath, mapId, assetsOnly)
    if (assetsOnly) {
      await resolveImageAsset(record.bytes, relative, relative, false)
    }
    const fileEntry: ReadFile = {
      path: fullPath,
      version: record.version,
      digest: await digest(record.bytes),
    }
    extraFilesByPath.set(fullPath, fileEntry)
    plannedFiles.push(fileEntry)
    nextIdentities.set(fullPath, record.identity)
  }

  await addFile('map.json')
  if (!nextLayoutAbsent) {
    await addFile('layout.json')
  }

  const notePathKeys = new Set<string>()
  for (const node of nextMap.nodes) {
    if (!node.notePath) continue
    const relNote = localPath(node.notePath)
    const pathKey = normalizeNotePathKey(relNote)
    if (notePathKeys.has(pathKey)) {
      throw new AtlasError('invalid_data', `不同节点引用了同一笔记路径：${relNote}`)
    }
    notePathKeys.add(pathKey)
    if (!/\.md$/i.test(relNote) || /(^|\/)(exports|\.transactions)(\/|$)/.test(relNote)) {
      throw new AtlasError('invalid_data', `${node.id} 的 notePath 必须是地图内 Markdown 文件`)
    }
    await addFile(relNote)
    const markdown = nextNotes[node.id] ?? ''
    for (const href of collectLocalImageHrefs(markdown)) {
      const relAsset = resolveNoteAssetPath(relNote, href)
      if (overlays.has(relAsset)) {
        const text = overlays.get(relAsset)
        if (text === null) throw new AtlasError('invalid_data', '候选引用已删除文件')
        await resolveImageAsset(encoder.encode(text!), relAsset, href, false)
      }
      await addFile(relAsset, true)
    }
  }

  for (const relative of overlays.keys()) {
    if (relative.endsWith('.image.json') && !seenPaths.has(mapPath(mapId, relative))) {
      throw new AtlasError('invalid_data', '新增图片未被正文引用')
    }
  }

  return {
    nextMap,
    nextLayout,
    nextLayoutAbsent,
    nextNotes,
    plannedFiles,
    plannedIdentities: nextIdentities,
  }
}

async function buildCommittedState(
  port: MapFilePort,
  mapId: string,
  plan: CandidatePlan,
  ordered: ReadonlyMap<string, string | null>,
  mutations: readonly Mutation[],
  writtenVersions: ReadonlyMap<string, string | null>,
) {
  const changedFullPaths = new Set(mutations.map((m) => mapPath(mapId, m.path)))
  const encoder = new TextEncoder()
  const finalFiles: ReadFile[] = []
  const finalIdentities = new Map<string, string>(plan.plannedIdentities)
  const prefixLen = mapPath(mapId, 'map.json').length - 'map.json'.length

  for (const planned of plan.plannedFiles) {
    if (!changedFullPaths.has(planned.path)) {
      finalFiles.push(planned)
      continue
    }
    const rel = planned.path.slice(prefixLen)
    const afterText = ordered.get(rel)
    if (afterText === null || afterText === undefined) continue
    const isAsset = planned.path.startsWith(`${DATA_ROOT}/${mapId}/assets/`)
    let version = writtenVersions.get(rel) ?? ''
    if (port.verify) {
      const checked = await port.verify(planned.path, mapId, isAsset)
      if (version && checked.version !== version) {
        throw new AtlasError('version_conflict', `写入后文件版本变化：${rel}`)
      }
      version = checked.version
      finalIdentities.set(planned.path, checked.identity)
    }
    finalFiles.push({
      path: planned.path,
      version,
      digest: await digest(encoder.encode(afterText)),
    })
  }
  const untouchedOk = await verifySnapshotFiles(
    port,
    mapId,
    finalFiles,
    finalIdentities,
    changedFullPaths,
  )
  if (!untouchedOk) {
    throw new AtlasError('version_conflict', '候选以外文件在保存期间变化')
  }
  if (plan.nextLayoutAbsent && !(await port.absent(mapPath(mapId, 'layout.json')))) {
    throw new AtlasError('version_conflict', '保存期间外部新增了布局文件')
  }
  const committedFingerprint = await fingerprint(finalFiles)
  return { finalFiles, finalIdentities, committedFingerprint }
}

export async function releaseFailedCreateWithPorts(
  files: MapFilePort,
  metadata: TransactionPort,
  mapId: string,
  operationId: string,
  request: string,
  code: string,
  cache: MapRepositoryCache = defaultRepositoryCache,
  workspaceRoot: string = files.workspaceKey,
) {
  const matches = (state: Awaited<ReturnType<typeof inspectCreatePlaceholder>>) =>
    state?.operationId === operationId && state.request === request
  if (
    !(await metadata.read(`.transactions/${operationId}/reservation.json`)) &&
    !(await metadata.read(`.transactions/${operationId}/failed.json`))
  ) {
    return true
  }
  const state = await inspectCreatePlaceholder(files, mapId)
  if (!matches(state)) return false
  if (state?.state === 'discarded') return true
  const lockText = JSON.stringify({
    kind: 'create-cleanup',
    owner: randomUUID(),
    operationId,
    request,
  })
  await metadata.put(ACTIVE_LOCK, lockText, null)
  try {
    const current = await inspectCreatePlaceholder(files, mapId, lockText)
    if (!matches(current)) return false
    const prefix = `.transactions/${operationId}`
    if (current?.state === 'cleanup_pending' || current?.state === 'discarded') {
      for (const name of ['reservation.json', 'failed.json']) {
        const path = `${prefix}/${name}`
        const record = await metadata.read(path)
        if (!record) continue
        const binding = name === 'reservation.json' ? record.text : JSON.parse(record.text).request
        if (binding !== request) throw new AtlasError('operation_conflict', '创建资料已变化，停止清理')
        await metadata.remove(path, record.version)
      }
      return true
    }
    const failed = await metadata.read(`${prefix}/failed.json`)
    if (!failed) {
      await metadata.put(
        `${prefix}/failed.json`,
        JSON.stringify({ kind: 'failed_create', operationId, request, code }),
        null,
      )
    }
    const reservation = await metadata.read(`${prefix}/reservation.json`)
    if (reservation) {
      if (reservation.text !== request) {
        throw new AtlasError('operation_conflict', '创建占位已改变，保留资料')
      }
      await metadata.remove(`${prefix}/reservation.json`, reservation.version)
    }
    return true
  } finally {
    const lock = await metadata.read(ACTIVE_LOCK)
    if (lock?.text === lockText) await metadata.remove(ACTIVE_LOCK, lock.version)
    cache.evictMap(workspaceRoot, mapId)
  }
}

export async function cleanupCreateWithPorts(
  files: MapFilePort,
  metadata: TransactionPort,
  workspaceRoot: string,
  mapId: string,
  operationId: string,
  readOnly: boolean,
  signal: AbortSignal,
  cache: MapRepositoryCache = defaultRepositoryCache,
  beforeLock?: () => void | Promise<void>,
) {
  signal.throwIfAborted()
  if (readOnly) throw new AtlasError('permission_denied', '只读会话不能清理创建记录')
  const prior = await inspectCreatePlaceholder(files, mapId)
  if (!prior || prior.operationId !== operationId) {
    throw new AtlasError(
      'cleanup_refused',
      '只能清理已识别且没有活动事务的未完成创建；完整地图、未知内容及待恢复资料保留',
    )
  }
  if (prior.state === 'discarded') {
    return { status: 'success', mapId, operationId, summary: '该创建记录已清理，旧请求已作废' }
  }
  const lockText = JSON.stringify({
    kind: 'create-cleanup',
    owner: randomUUID(),
    operationId,
    request: prior.request,
  })
  signal.throwIfAborted()
  await beforeLock?.()
  await metadata.put(ACTIVE_LOCK, lockText, null)
  try {
    const current = await inspectCreatePlaceholder(files, mapId, lockText)
    if (!current || current.operationId !== operationId || current.request !== prior.request) {
      throw new AtlasError('cleanup_refused', '创建状态已变化，未删除资料')
    }
    const marker = '.transactions/discarded-create.json'
    if (!(await metadata.read(marker))) {
      await metadata.put(
        marker,
        JSON.stringify({ kind: 'discarded_create', mapId, operationId, request: current.request }),
        null,
      )
    }
    for (const name of ['reservation.json', 'failed.json']) {
      const path = `.transactions/${operationId}/${name}`
      const record = await metadata.read(path)
      if (!record) continue
      const request = name === 'reservation.json' ? record.text : JSON.parse(record.text).request
      if (request !== current.request) {
        throw new AtlasError('operation_conflict', '创建记录已变化，停止清理')
      }
      await metadata.remove(path, record.version)
    }
    const after = await inspectCreatePlaceholder(files, mapId, lockText)
    if (after?.state !== 'discarded') {
      throw new AtlasError('cleanup_incomplete', '请求已作废，发现额外内容或状态变化，保留现场')
    }
    return { status: 'success', mapId, operationId, summary: '未完成创建已清理，旧请求已作废' }
  } finally {
    const lock = await metadata.read(ACTIVE_LOCK)
    if (lock?.text === lockText) await metadata.remove(ACTIVE_LOCK, lock.version)
    cache.evictMap(workspaceRoot, mapId, { includeReceipts: true, includeEditMemory: true })
  }
}

export interface MapRepositoryOptions {
  unabortableStorage?: AtlasStorage
  cache?: MapRepositoryCache
  signal?: AbortSignal
  sessionId?: string
}

export interface MapRepository {
  readonly storage: AtlasStorage
  readonly unabortableStorage: AtlasStorage
  readonly cache: MapRepositoryCache
  readonly workspaceKey: string
  listMapHeaders(excluded?: ReadonlySet<string>, retired?: ReadonlySet<string>): Promise<MapListing>
  listLibraryAndMaps(): Promise<MapListing>
  readLibrary(): Promise<LibraryState>
  saveLibrary(data: MapLibrary, version: string | null): Promise<LibraryState>
  createMap(title: string): Promise<string>
  renameMap(mapId: string, title: string, previousTitle: string): Promise<void>
  readSnapshot(
    mapId: string,
    options?: { allowResourceErrors?: boolean; omitResources?: boolean },
  ): Promise<MapSnapshot>
  readMapWithConditional(
    mapId: string,
    options?: { omitResources?: boolean; ifNoneMatch?: string },
  ): Promise<MapSnapshot | { notModified: true; fingerprint: string }>
  readNodeResources(
    mapId: string,
    nodeIds?: readonly string[],
  ): Promise<{ resources: Record<string, string>; diagnostics: Diagnostic[] }>
  editStatus(req: EditStatusRequest): Promise<EditStatusResult>
  commitEdit(
    req: EditRequest,
  ): Promise<{ operationId: string; noChange: boolean; committedFingerprint: string; snapshot: MapSnapshot }>
  migrateLegacyMap(
    req: MigrateLegacyRequest,
  ): Promise<{ migrated: boolean; changes: string[]; snapshot: MapSnapshot }>
  recoverMap(req: RecoverMapRequest): Promise<RecoverMapResult>
  purgeMap(mapId: string): Promise<void>
  purgeMaps(
    mapIds: readonly string[],
    version: string | null,
    beforeStart?: () => void | Promise<void>,
  ): Promise<{ deletedIds: string[]; failures: { id: string; message: string }[]; library: LibraryState }>
  cleanupCreate(
    mapId: string,
    operationId: string,
    beforeLock?: () => void | Promise<void>,
  ): Promise<{ status: string; mapId: string; operationId: string; summary: string }>
  releaseFailedCreate(mapId: string, operationId: string, request: string, code: string): Promise<boolean>
  cleanupOrphanAssets(
    mapId: string,
    expectedFingerprint: string,
    assetIds?: readonly string[],
  ): Promise<{ deletedAssetIds: string[]; skipped: { id: string; reason: string }[] }>
  compactRetired(keepRecent?: number): Promise<{ compactedIds: string[]; library: LibraryState }>
  commitToolTransaction<T>(
    mapId: string,
    owner: string,
    operationId: string,
    request: string,
    mutations: Mutation[],
    result: unknown,
    verify: () => Promise<void>,
    finalize?: (writtenVersions: ReadonlyMap<string, string | null>) => Promise<T>,
    options?: { skipReplay?: boolean },
  ): Promise<T>
  evict(mapId: string, options?: { includeReceipts?: boolean; includeEditMemory?: boolean }): void
}

async function updateLibraryWithRetry(
  storage: AtlasStorage,
  mutator: (current: LibraryState) => MapLibrary | null,
  maxRetries = 5,
): Promise<LibraryState> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const current = await storage.library.read()
    const next = mutator(current)
    if (!next) return current
    try {
      return await storage.library.save(next, current.version)
    } catch (e) {
      if (errorCode(e) !== 'version_conflict' || attempt === maxRetries - 1) throw e
    }
  }
  return storage.library.read()
}

export async function readMapWithConditionalFromPort(
  port: MapFilePort,
  workspaceRoot: string,
  mapId: string,
  options?: { omitResources?: boolean; ifNoneMatch?: string },
  cache: MapRepositoryCache = defaultRepositoryCache,
): Promise<MapSnapshot | { notModified: true; fingerprint: string }> {
  if (options?.ifNoneMatch) {
    const cached = await getVerifiedSnapshotFromPort(port, workspaceRoot, mapId, cache)
    if (cached && cached.snapshot.fingerprint === options.ifNoneMatch) {
      return { notModified: true, fingerprint: cached.snapshot.fingerprint }
    }
  }
  const meta = await readSnapshotWithMeta(port, mapId, true, { omitResources: options?.omitResources })
  cache.storeSnapshot(workspaceRoot, mapId, meta.snapshot, meta.identities, meta.layoutAbsent)
  if (options?.ifNoneMatch && meta.snapshot.fingerprint && meta.snapshot.fingerprint === options.ifNoneMatch) {
    return { notModified: true, fingerprint: meta.snapshot.fingerprint }
  }
  return meta.snapshot
}

async function getVerifiedSnapshotFromPort(
  port: MapFilePort,
  workspaceRoot: string,
  mapId: string,
  cache: MapRepositoryCache,
): Promise<VerifiedSnapshotEntry | null> {
  if (!port.verify) return null
  const entry = cache.getSnapshotEntry(workspaceRoot, mapId)
  if (!entry) return null
  const [activeAbsent, purgeAbsent, layoutStillAbsent] = await Promise.all([
    port.absent(mapPath(mapId, ACTIVE_LOCK)),
    port.absent(mapPath(mapId, PURGE_MANIFEST)),
    entry.layoutAbsent ? port.absent(mapPath(mapId, 'layout.json')) : Promise.resolve(true),
  ])
  if (!activeAbsent || !purgeAbsent || (entry.layoutAbsent && !layoutStillAbsent)) {
    cache.deleteSnapshot(workspaceRoot, mapId)
    return null
  }
  const ok = await verifySnapshotFiles(port, mapId, entry.snapshot.files, entry.identities)
  if (!ok) {
    cache.deleteSnapshot(workspaceRoot, mapId)
    return null
  }
  cache.touchSnapshot(workspaceRoot, mapId, entry)
  return entry
}

async function getOrReadVerifiedSnapshotFromPort(
  port: MapFilePort,
  workspaceRoot: string,
  mapId: string,
  cache: MapRepositoryCache,
): Promise<VerifiedSnapshotEntry> {
  const cached = await getVerifiedSnapshotFromPort(port, workspaceRoot, mapId, cache)
  if (cached) return cached
  const meta = await readSnapshotWithMeta(port, mapId, false, { omitResources: true })
  cache.storeSnapshot(workspaceRoot, mapId, meta.snapshot, meta.identities, meta.layoutAbsent)
  return {
    key: `${workspaceComparisonKey(workspaceRoot)}\0${mapId}`,
    snapshot: meta.snapshot,
    identities: meta.identities,
    layoutAbsent: meta.layoutAbsent,
  }
}

/**
 * Single deep repository module owning map reads, lightweight header listing,
 * concurrency-guarded single-file & multi-file writes, single-pass legacy migration,
 * crash recovery, permanent deletion, orphan cleanup, and automatic cache invalidation.
 */
export function createMapRepository(
  storage: AtlasStorage,
  options: MapRepositoryOptions = {},
): MapRepository {
  const unabortable = options.unabortableStorage ?? storage
  const cache = options.cache ?? defaultRepositoryCache
  const signal = options.signal ?? storage.fs.signal ?? new AbortController().signal
  const sessionId = options.sessionId ?? ''
  const workspaceKey = storage.workspaceKey
  const port = storage.mapPort

  async function tryReadRecoveredSnapshot(
    mapId: string,
    omitResources: boolean,
  ): Promise<{ snapshot?: MapSnapshot; purgePending: boolean }> {
    const purgePending = !(await port.absent(mapPath(mapId, PURGE_MANIFEST)))
    if (purgePending) return { snapshot: undefined, purgePending: true }
    try {
      const snapshot = await readSnapshot(port, mapId, true, { omitResources })
      return { snapshot, purgePending: false }
    } catch {
      return { snapshot: undefined, purgePending: false }
    }
  }

  async function recoverMap(req: RecoverMapRequest): Promise<RecoverMapResult> {
    signal.throwIfAborted()
    const mode = req.mode ?? 'safe'
    const omitResources = req.omitResources ?? true
    const txPort = unabortable.transactionPort(req.mapId)
    try {
      const lock = await txPort.read(ACTIVE_LOCK)
      if (!lock) {
        const { snapshot, purgePending } = await tryReadRecoveredSnapshot(req.mapId, omitResources)
        return {
          outcome: 'already_clean',
          message: purgePending
            ? '导图无异常锁定，但存在未完成的永久删除，请在回收站继续删除。'
            : '导图状态正常，无需恢复。',
          snapshot,
          ...(purgePending ? { purgePending: true } : {}),
        }
      }

      if (mode === 'force_unlock') {
        await txPort.remove(ACTIVE_LOCK, lock.version)
        const { snapshot, purgePending } = await tryReadRecoveredSnapshot(req.mapId, omitResources)
        return {
          outcome: 'unlocked',
          message: purgePending
            ? '已解除异常锁定；该导图存在未完成的永久删除，请在回收站继续删除。'
            : '已解除异常锁定并保留当前磁盘内容。',
          snapshot,
          ...(purgePending ? { purgePending: true } : {}),
        }
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(lock.text)
      } catch {
        return {
          outcome: 'manual_unlock_required',
          message: '异常锁定记录已损坏，无法自动无损回退；您可以确认解除异常锁定并保留当前磁盘内容。',
          affectedPaths: [ACTIVE_LOCK],
          canForceUnlock: true,
        }
      }

      if (
        parsed &&
        typeof parsed === 'object' &&
        'kind' in parsed &&
        ((parsed as { kind?: unknown }).kind === 'purge' ||
          (parsed as { kind?: unknown }).kind === 'create-cleanup')
      ) {
        const current = await txPort.read(ACTIVE_LOCK)
        if (current && current.text === lock.text) {
          await txPort.remove(ACTIVE_LOCK, current.version)
        }
        const { snapshot, purgePending } = await tryReadRecoveredSnapshot(req.mapId, omitResources)
        return {
          outcome: 'unlocked',
          message: purgePending
            ? '已自动清理中断的删除锁定；请在回收站继续完成永久删除。'
            : '已自动清理残留的孤立操作锁定。',
          snapshot,
          ...(purgePending ? { purgePending: true } : {}),
        }
      }

      try {
        const tx = new Transactions(txPort, randomUUID())
        const outcome = await tx.recover()
        const { snapshot, purgePending } = await tryReadRecoveredSnapshot(req.mapId, omitResources)
        const message =
          outcome === 'finalized'
            ? '检测到已提交的保存记录，已自动补齐收尾并解除锁定。'
            : outcome === 'rolled_back'
              ? '检测到未完结的保存记录，已自动无损回退至提交前状态。'
              : '导图状态正常，无需恢复。'
        return {
          outcome,
          message,
          snapshot,
          ...(purgePending ? { purgePending: true } : {}),
        }
      } catch (e) {
        const affectedPaths =
          e instanceof CommitError && e.affectedPaths?.length ? e.affectedPaths : [ACTIVE_LOCK]
        return {
          outcome: 'manual_unlock_required',
          message: `无法自动无损恢复（${e instanceof Error ? e.message : String(e)}）；您可以确认解除异常锁定并保留当前磁盘内容。`,
          affectedPaths,
          canForceUnlock: true,
        }
      }
    } finally {
      cache.evictMap(workspaceKey, req.mapId)
    }
  }

  async function purgeMap(id: string): Promise<void> {
    const metadata = unabortable.transactionPort(id)
    if (!(await port.absent(mapPath(id, ACTIVE_LOCK)))) {
      const recovered = await recoverMap({
        op: 'recoverMap',
        mapId: id,
        expectedWorkspaceKey: workspaceKey,
        mode: 'safe',
        omitResources: true,
      })
      if (recovered.outcome === 'manual_unlock_required') {
        throw new AtlasError('recovery_required', recovered.message)
      }
    }
    const lockText = JSON.stringify({ kind: 'purge', mapId: id, owner: randomUUID() })
    let claimed = false
    let stored = await metadata.read(PURGE_MANIFEST)
    let manifest: z.infer<typeof purgeManifestSchema>
    if (stored) {
      manifest = purgeManifestSchema.parse(JSON.parse(stored.text))
      if (manifest.mapId !== id) throw new AtlasError('invalid_data', '删除清单身份不匹配')
    } else {
      const snapshot = await readSnapshot(port, id)
      const prefix = mapPath(id, 'map.json').slice(0, -'map.json'.length)
      manifest = {
        mapId: id,
        state: 'deleting',
        files: snapshot.files
          .map((file) => ({ path: file.path.slice(prefix.length), version: file.version }))
          .sort((a, b) => Number(a.path === 'map.json') - Number(b.path === 'map.json')),
      }
    }
    for (const file of manifest.files) {
      if (
        file.path !== localPath(file.path) ||
        /(^|\/)(exports|\.transactions)(\/|$)/.test(file.path) ||
        (!['map.json', 'layout.json'].includes(file.path) &&
          !file.path.endsWith('.md') &&
          !file.path.startsWith('assets/'))
      ) {
        throw new AtlasError('invalid_data', '删除清单含非内容文件，拒绝执行')
      }
    }
    try {
      await metadata.put(ACTIVE_LOCK, lockText, null)
      claimed = true
      if (!stored) {
        await metadata.put(PURGE_MANIFEST, JSON.stringify(manifest), null)
        stored = await metadata.read(PURGE_MANIFEST)
      }
      if (manifest.state === 'completed') {
        for (const file of manifest.files) {
          if (!(await port.absent(mapPath(id, file.path)))) {
            throw new AtlasError('version_conflict', '已删除地图出现新内容，保留新文件并停止')
          }
        }
        return
      }
      await unabortable.purgeVerifiedFiles(id, manifest.files, signal)
      for (const file of manifest.files) {
        if (!(await port.absent(mapPath(id, file.path)))) {
          throw new AtlasError('version_conflict', '删除期间出现新内容，保留新文件并停止')
        }
      }
      await metadata.put(
        PURGE_MANIFEST,
        JSON.stringify({ ...manifest, state: 'completed' }),
        stored!.version,
      )
    } finally {
      const lock = claimed ? await metadata.read(ACTIVE_LOCK) : null
      if (lock && lock.text === lockText) await metadata.remove(ACTIVE_LOCK, lock.version)
      cache.evictMap(workspaceKey, id, { includeReceipts: true, includeEditMemory: true })
    }
  }

  return {
    storage,
    unabortableStorage: unabortable,
    cache,
    workspaceKey,

    listMapHeaders: (excluded, retired) => listMapHeaders(port, excluded, retired),

    async listLibraryAndMaps() {
      let state: LibraryState | undefined
      let libraryError: unknown
      try {
        state = await storage.library.read()
      } catch (e) {
        libraryError = e
      }
      const purgedIds = state?.data.purgedMapIds ?? []
      const purgingIds = state?.data.purgingMapIds ?? []
      const retiredCreates = state?.data.retiredCreateIds ?? []
      const listing = await listMapHeaders(
        port,
        new Set([...purgedIds, ...purgingIds]),
        new Set([...purgedIds, ...retiredCreates]),
      )
      listing.library = state
      if (libraryError) {
        listing.diagnostics.push({
          path: 'library.json',
          code: errorCode(libraryError),
          message: String(libraryError),
        })
      }
      return listing
    },

    readLibrary: () => storage.library.read(),

    async saveLibrary(data, version) {
      const previous = await storage.library.read()
      if (
        (previous.data.purgingMapIds ?? []).some(
          (id) => !data.deletedMapIds?.includes(id) || !data.purgingMapIds?.includes(id),
        ) ||
        (previous.data.purgedMapIds ?? []).some((id) => !data.purgedMapIds?.includes(id))
      ) {
        throw new AtlasError('purge_pending', '永久删除已开始，不能还原该导图；请在回收站继续删除')
      }
      return storage.library.save(data, version)
    },

    createMap: (title) => storage.library.create(title),

    async renameMap(mapId, title, previousTitle) {
      const snapshot = await readSnapshot(port, mapId, false, { omitResources: true })
      if (snapshot.map.title !== previousTitle) {
        throw new AtlasError('version_conflict', '导图名称已变化，请刷新后重试')
      }
      const file = snapshot.files.find((f) => f.path === mapPath(mapId, 'map.json'))!
      try {
        await storage.library.rename(snapshot.map, title, file.version)
      } finally {
        cache.evictMap(workspaceKey, mapId)
      }
    },

    readSnapshot: (mapId, opts) =>
      readSnapshot(port, mapId, opts?.allowResourceErrors ?? false, {
        omitResources: opts?.omitResources,
      }),

    readMapWithConditional: (mapId, opts) =>
      readMapWithConditionalFromPort(port, workspaceKey, mapId, opts, cache),

    readNodeResources: (mapId, nodeIds) => readNodeResources(port, mapId, nodeIds),

    async editStatus(req): Promise<EditStatusResult> {
      const readOnlyTx: TransactionPort = {
        read: async (path) => {
          const full = mapPath(req.mapId, path)
          if (await port.absent(full)) return null
          const record = await port.read(full, req.mapId)
          return {
            text: new TextDecoder('utf-8', { fatal: true }).decode(record.bytes),
            version: record.version,
          }
        },
        put: async () => {
          throw new AtlasError('permission_denied', '回执查询不写入')
        },
        remove: async () => {
          throw new AtlasError('permission_denied', '回执查询不删除')
        },
      }
      let receipt = (await new Transactions(readOnlyTx, randomUUID()).replay(
        req.operationId,
        req.requestDigest,
      )) as { committedFingerprint?: string } | undefined
      if (!receipt) {
        receipt = cache.lookupReceipt(workspaceKey, req.mapId, req.operationId, req.requestDigest)
      }
      const verified = await getOrReadVerifiedSnapshotFromPort(port, workspaceKey, req.mapId, cache)
      const snapshot: MapSnapshot = req.omitResources
        ? verified.snapshot
        : {
            ...verified.snapshot,
            resources: await materializeResources(port, req.mapId, verified.snapshot.files, false),
          }
      if (receipt && snapshot.fingerprint !== receipt.committedFingerprint) {
        throw new AtlasError('version_conflict', '该操作已提交，但磁盘已有后续版本；本地副本保留')
      }
      const memory = cache.getEditMemory(workspaceKey, req.mapId, sessionId)
      if (memory) cache.touchEditMemory(workspaceKey, req.mapId, sessionId, memory)
      if (receipt) acceptEditMemory(memory, req.operationId, req.requestDigest, snapshot.fingerprint)
      return {
        state: receipt ? 'committed' : 'absent',
        snapshot,
        committedFingerprint: receipt?.committedFingerprint,
      }
    },

    async commitEdit(req) {
      if (new TextEncoder().encode(JSON.stringify(req)).length > 24 * 1024 * 1024) {
        throw new AtlasError('resource_too_large', '请求超过 24 MiB')
      }
      const { omitResources, ...canonicalReq } = req
      const txPort = unabortable.transactionPort(req.mapId)
      const tx = new Transactions(txPort, randomUUID())
      const request = await digest(canonicalJson(canonicalReq))

      // 重放检查（含 .transactions/active.json 活动锁检测：面对并发跨进程锁时绝不窃锁或脏写）。
      let replay = (await tx.replay(req.operationId, request)) as
        | { committedFingerprint: string }
        | undefined
      if (!replay) {
        replay = cache.lookupReceipt(workspaceKey, req.mapId, req.operationId, request)
      }
      if (replay) {
        const verified = await getOrReadVerifiedSnapshotFromPort(port, workspaceKey, req.mapId, cache)
        const snapshot: MapSnapshot = omitResources
          ? verified.snapshot
          : {
              ...verified.snapshot,
              resources: await materializeResources(port, req.mapId, verified.snapshot.files, false),
            }
        if (snapshot.fingerprint !== replay.committedFingerprint) {
          throw new AtlasError('version_conflict', '该操作已保存，但随后出现外部修改，请重新读取')
        }
        acceptEditMemory(
          cache.getEditMemory(workspaceKey, req.mapId, sessionId),
          req.operationId,
          request,
          snapshot.fingerprint,
        )
        return { operationId: req.operationId, noChange: false, ...replay, snapshot }
      }

      const base = await getOrReadVerifiedSnapshotFromPort(port, workspaceKey, req.mapId, cache)
      const snapshot = base.snapshot
      if (snapshot.fingerprint !== req.expectedFingerprint) {
        throw new AtlasError('version_conflict', '地图已变化，保留本地修改')
      }
      let memory = cache.getEditMemory(workspaceKey, req.mapId, sessionId)
      if (!memory || memory.fingerprint !== snapshot.fingerprint) {
        memory = { fingerprint: snapshot.fingerprint, paths: new Map(), plots: new Map() }
      }
      cache.touchEditMemory(workspaceKey, req.mapId, sessionId, memory)
      for (const n of snapshot.map.nodes) if (n.notePath) memory.paths.set(n.id, n.notePath)

      const plotChanges: PlotChanges = {
        operationId: req.operationId,
        request,
        removed: [],
        restored: [],
      }
      const files = new Map<string, string | null>()
      const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'
      let nextMap: KnowledgeMap = snapshot.map
      let nextLayout: MapLayout | undefined = snapshot.layout
      let nextLayoutAbsent = base.layoutAbsent
      let nextNotes: Record<string, string> = snapshot.notes

      if (req.edit.kind === 'details') {
        const e = req.edit
        const node = snapshot.map.nodes.find((n) => n.id === e.nodeId)
        if (!node) throw new AtlasError('invalid_data', '节点不存在')
        const delta = manualPlotDelta(snapshot.notes[e.nodeId] ?? '', e.markdown)
        const removals = new Set(req.removedPlots ?? [])
        if (
          !delta ||
          removals.size !== delta.removed.length ||
          delta.removed.some(([id]) => !removals.has(id))
        ) {
          throw new AtlasError('invalid_data', '手动编辑只能移动或显式删除已存在的图表')
        }
        const key = (id: string) => JSON.stringify([e.nodeId, id])
        for (const [id, raw] of delta.restored) {
          if (memory.plots.get(key(id)) !== (await digest(raw))) {
            throw new AtlasError('invalid_data', '只能撤销当前会话已保存的整图删除')
          }
          plotChanges.restored.push(key(id))
        }
        for (const [id, raw] of delta.removed) {
          plotChanges.removed.push([key(id), await digest(raw)])
        }
        const draftMap: KnowledgeMap = structuredClone(snapshot.map)
        const note = draftMap.nodes.find((n) => n.id === e.nodeId)!
        note.title = e.title
        note.summary = e.summary
        if (e.markdown) {
          note.notePath = node.notePath ?? memory.paths.get(e.nodeId) ?? `notes/${e.nodeId}.md`
        } else {
          delete note.notePath
        }
        if (
          note.notePath &&
          snapshot.map.nodes.some(
            (n) =>
              n.id !== e.nodeId &&
              n.notePath &&
              normalizeNotePathKey(n.notePath) === normalizeNotePathKey(note.notePath!),
          )
        ) {
          throw new AtlasError('invalid_data', '原笔记路径已被其他节点占用')
        }
        const checkedMap = validateMap(draftMap, snapshot.map.id)
        if (!checkedMap.ok) {
          throw new AtlasError('invalid_data', '候选结构无效', checkedMap.diagnostics)
        }
        const validatedNode = checkedMap.value.nodes.find((n) => n.id === e.nodeId)!
        nextMap = checkedMap.value
        nextNotes = { ...snapshot.notes, [e.nodeId]: e.markdown }
        if (JSON.stringify(nextMap) !== JSON.stringify(snapshot.map)) {
          files.set('map.json', json(nextMap))
        }
        if (validatedNode.notePath) {
          if (!node.notePath && (await txPort.read(validatedNode.notePath))) {
            throw new AtlasError('version_conflict', '笔记目标已有文件，保留本地内容')
          }
          if (!node.notePath || e.markdown !== (snapshot.notes[e.nodeId] ?? '')) {
            files.set(validatedNode.notePath, e.markdown)
          }
        } else if (node.notePath) {
          files.set(node.notePath, null)
        }
        let total = 0
        const seen = new Set<string>()
        for (const raw of e.images) {
          const asset = await validateImage(raw)
          if (seen.has(asset.id)) throw new AtlasError('invalid_data', '重复图片 ID')
          seen.add(asset.id)
          const path = `assets/${asset.id}.image.json`
          if (!e.markdown.includes(asset.id + '.image.json')) {
            throw new AtlasError('invalid_data', '不保存正文未使用的新增图片')
          }
          const existing = await txPort.read(path)
          const content = json(asset)
          if (existing) {
            const prior = await validateImage(JSON.parse(existing.text))
            if (JSON.stringify(prior) !== JSON.stringify(asset)) {
              throw new AtlasError('operation_conflict', '图片 ID 已被其他内容占用')
            }
          } else {
            total += asset.byteLength
            if (total > 16 * 1024 * 1024) {
              throw new AtlasError('resource_too_large', '单次新增图片超过 16 MiB')
            }
            files.set(path, content)
          }
        }
      } else {
        if (req.removedPlots?.length) {
          throw new AtlasError('invalid_data', '布局请求不能包含图表删除')
        }
        const e = req.edit
        const view = snapshot.map.views.find((v) => v.id === e.viewId)
        if (
          !view ||
          e.layout.viewId !== e.viewId ||
          e.layout.nodes.some((n) => !view.occurrences.some((o) => o.nodeId === n.nodeId)) ||
          e.layout.groups.some((g) => !view.groups.some((x) => x.id === g.groupId))
        ) {
          throw new AtlasError('invalid_data', '布局目标越界')
        }
        if (
          !e.layout.mode ||
          e.layout.nodes.length !== view.occurrences.length ||
          e.layout.groups.length !== view.groups.length
        ) {
          throw new AtlasError('invalid_data', '布局必须包含完整目标视图')
        }
        const normalizedExisting = migrateLegacyLayout(snapshot.layout, snapshot.map).layout
        const others = (normalizedExisting?.views ?? [])
          .filter((v) => v.viewId !== e.viewId)
          .map((v) => ({ ...v, mode: v.mode ?? 'vertical' }))
        const candidateLayout: MapLayout = {
          schemaVersion: 2,
          mapId: snapshot.map.id,
          views: [...others, e.layout],
        }
        const checkedLayout = validateLayout(candidateLayout, snapshot.map)
        if (!checkedLayout.ok) {
          throw new AtlasError('invalid_layout', '布局文件校验失败', checkedLayout.diagnostics)
        }
        nextLayout = checkedLayout.value
        nextLayoutAbsent = false
        files.set('layout.json', json(candidateLayout))
      }

      const plan = await buildCandidatePlan(
        port,
        req.mapId,
        base,
        nextMap,
        nextLayout,
        nextLayoutAbsent,
        nextNotes,
        files,
      )

      const ordered = new Map(
        [...files].sort(([a], [b]) => Number(b.endsWith('.image.json')) - Number(a.endsWith('.image.json'))),
      )
      const mutations = await fileMutations(txPort, ordered)
      for (const change of mutations) {
        if (change.before && !snapshot.files.some((f) => f.path === mapPath(req.mapId, change.path))) {
          throw new AtlasError('version_conflict', '新文件目标已被外部占用')
        }
      }
      if (!mutations.length) {
        const cleanSnapshot: MapSnapshot = omitResources
          ? snapshot
          : { ...snapshot, resources: await materializeResources(port, req.mapId, snapshot.files, false) }
        return {
          operationId: req.operationId,
          committedFingerprint: cleanSnapshot.fingerprint,
          snapshot: cleanSnapshot,
          noChange: true,
        }
      }

      // 单文件快速路径：先原子获取 .transactions/active.json 跨进程互斥守卫，再条件写目标文件，
      // 成功后用内存回执并释放锁（零 .transactions/<opId>/ 目录堆积）；失败则按标准 Journal 回滚。
      const [only] = mutations
      const isSingleFileFastPath =
        mutations.length === 1 &&
        only.after !== null &&
        !only.path.endsWith('.image.json') &&
        (only.path === 'layout.json' || (only.path.endsWith('.md') && only.before !== null))

      memory.pending = plotChanges

      if (isSingleFileFastPath) {
        signal.throwIfAborted()
        const targetFullPath = mapPath(req.mapId, only.path)
        const expectedBaseVersion = snapshot.files.find((f) => f.path === targetFullPath)?.version ?? null
        if ((only.before?.version ?? null) !== expectedBaseVersion) {
          cache.evictMap(workspaceKey, req.mapId)
          throw new AtlasError('version_conflict', `文件变化：${only.path}`)
        }
        const fastOwner = randomUUID()
        const fastTx = new Transactions(txPort, fastOwner)
        const guardJournalText = JSON.stringify({
          owner: fastOwner,
          operationId: req.operationId,
          request,
          state: 'prepared',
          changes: [only],
          result: { operationId: req.operationId, noChange: false },
        })
        let lockVersion: string | undefined
        let wroteTarget = false
        try {
          try {
            const claimed = await txPort.put(ACTIVE_LOCK, guardJournalText, null)
            lockVersion =
              typeof claimed === 'string' ? claimed : (await txPort.read(ACTIVE_LOCK))?.version
          } catch (claimErr) {
            if (isAlreadyExistsError(claimErr)) {
              throw new AtlasError('recovery_required', '地图存在活动并发操作，暂不开放')
            }
            throw claimErr
          }
          if (!(await port.absent(mapPath(req.mapId, PURGE_MANIFEST)))) {
            throw new AtlasError('purge_pending', '地图正在永久删除或已删除；请在回收站重试未完成的删除')
          }
          const writtenVersion = await txPort.put(only.path, only.after!, only.before?.version ?? null)
          wroteTarget = true
          signal.throwIfAborted()
          const { finalFiles, finalIdentities, committedFingerprint } = await buildCommittedState(
            port,
            req.mapId,
            plan,
            ordered,
            mutations,
            new Map([[only.path, typeof writtenVersion === 'string' ? writtenVersion : '']]),
          )
          if (lockVersion) {
            await txPort.remove(ACTIVE_LOCK, lockVersion)
            lockVersion = undefined
          }
          acceptEditMemory(memory, req.operationId, request, committedFingerprint)
          cache.recordReceipt(workspaceKey, req.mapId, req.operationId, request, committedFingerprint)
          const saved: MapSnapshot = {
            map: plan.nextMap,
            layout: plan.nextLayout,
            notes: plan.nextNotes,
            resources: await materializeResources(port, req.mapId, finalFiles, omitResources),
            files: finalFiles,
            fingerprint: committedFingerprint,
            writable: true,
            diagnostics: [],
            workspaceKey: port.workspaceKey,
          }
          cache.storeSnapshot(workspaceKey, req.mapId, saved, finalIdentities, plan.nextLayoutAbsent)
          return { operationId: req.operationId, noChange: false, committedFingerprint, snapshot: saved }
        } catch (e) {
          cache.evictMap(workspaceKey, req.mapId)
          if (lockVersion !== undefined) {
            if (!wroteTarget) {
              const lock = await txPort.read(ACTIVE_LOCK).catch(() => null)
              if (lock && lock.text === guardJournalText) {
                await txPort.remove(ACTIVE_LOCK, lock.version).catch(() => {})
              }
              throw e
            }
            try {
              await fastTx.recover()
            } catch (recovery) {
              const affectedPaths =
                recovery instanceof CommitError && recovery.affectedPaths?.length
                  ? recovery.affectedPaths
                  : undefined
              throw new CommitError(
                'recovery_required',
                `保留操作资料：${String(e)}；${String(recovery)}`,
                affectedPaths,
              )
            }
            throw new CommitError('failed_rolled_back', `提交失败，已回退：${String(e)}`)
          }
          throw e
        }
      }

      // 多文件完整事务路径：保留完整前后镜像回滚，使用并发轻量 verify 替代冗余全图 readSnapshot。
      let committedState:
        | { finalFiles: ReadFile[]; finalIdentities: Map<string, string>; committedFingerprint: string }
        | undefined
      try {
        const result = (await tx.commit(
          req.operationId,
          request,
          mutations,
          { operationId: req.operationId, noChange: false },
          async () => {
            signal.throwIfAborted()
            const ok = await verifySnapshotFiles(port, req.mapId, snapshot.files, base.identities)
            if (!ok) throw new AtlasError('version_conflict', '提交前地图变化')
            if (base.layoutAbsent && !(await port.absent(mapPath(req.mapId, 'layout.json')))) {
              throw new AtlasError('version_conflict', '提交前地图新增了布局')
            }
            if (!(await port.absent(mapPath(req.mapId, PURGE_MANIFEST)))) {
              throw new AtlasError('purge_pending', '提交前地图开始永久删除')
            }
          },
          async (writtenVersions) => {
            signal.throwIfAborted()
            committedState = await buildCommittedState(
              port,
              req.mapId,
              plan,
              ordered,
              mutations,
              writtenVersions,
            )
            return {
              operationId: req.operationId,
              noChange: false,
              committedFingerprint: committedState.committedFingerprint,
            }
          },
          { skipReplay: true },
        )) as { committedFingerprint: string }

        acceptEditMemory(memory, req.operationId, request, result.committedFingerprint)
        if (committedState && committedState.committedFingerprint === result.committedFingerprint) {
          const saved: MapSnapshot = {
            map: plan.nextMap,
            layout: plan.nextLayout,
            notes: plan.nextNotes,
            resources: await materializeResources(port, req.mapId, committedState.finalFiles, omitResources),
            files: committedState.finalFiles,
            fingerprint: committedState.committedFingerprint,
            writable: true,
            diagnostics: [],
            workspaceKey: port.workspaceKey,
          }
          cache.storeSnapshot(
            workspaceKey,
            req.mapId,
            saved,
            committedState.finalIdentities,
            plan.nextLayoutAbsent,
          )
          return { operationId: req.operationId, noChange: false, ...result, snapshot: saved }
        }
        cache.evictMap(workspaceKey, req.mapId)
        const meta = await readSnapshotWithMeta(port, req.mapId, false, { omitResources })
        if (meta.snapshot.fingerprint !== result.committedFingerprint) {
          throw new AtlasError('version_conflict', '保存后出现外部修改')
        }
        cache.storeSnapshot(workspaceKey, req.mapId, meta.snapshot, meta.identities, meta.layoutAbsent)
        return { operationId: req.operationId, noChange: false, ...result, snapshot: meta.snapshot }
      } catch (e) {
        cache.evictMap(workspaceKey, req.mapId)
        throw e
      }
    },

    async migrateLegacyMap(req) {
      const { omitResources, ...canonicalReq } = req
      const txPort = unabortable.transactionPort(req.mapId)
      const tx = new Transactions(txPort, randomUUID())
      const request = await digest(canonicalJson(canonicalReq))

      const replay = (await tx.replay(req.operationId, request)) as
        | { committedFingerprint: string; changes?: string[] }
        | undefined
      if (replay) {
        const verified = await getOrReadVerifiedSnapshotFromPort(port, workspaceKey, req.mapId, cache)
        const snapshot: MapSnapshot = omitResources
          ? verified.snapshot
          : {
              ...verified.snapshot,
              resources: await materializeResources(port, req.mapId, verified.snapshot.files, false),
            }
        if (snapshot.fingerprint !== replay.committedFingerprint) {
          throw new AtlasError('version_conflict', '旧格式迁移已完成，但磁盘已有后续版本')
        }
        return { migrated: true, changes: replay.changes ?? [], snapshot }
      }

      // 单趟读取：冷缓存仅读一次完整快照，热缓存零读盘，不再 5 次重复 readSnapshot。
      const base = await getOrReadVerifiedSnapshotFromPort(port, workspaceKey, req.mapId, cache)
      const snapshot = base.snapshot
      if (snapshot.fingerprint !== req.expectedFingerprint) {
        throw new AtlasError('version_conflict', '地图已变化，取消旧格式自动迁移')
      }

      const plan = planLegacyMapMigration(snapshot, isValidNormalizedPlot)
      if (!plan.needsMigration) {
        const clean: MapSnapshot = omitResources
          ? snapshot
          : { ...snapshot, resources: await materializeResources(port, req.mapId, snapshot.files, false) }
        return { migrated: false, changes: [], snapshot: clean }
      }

      const files = new Map<string, string | null>()
      const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'
      let nextLayout: MapLayout | undefined = snapshot.layout
      let nextLayoutAbsent = base.layoutAbsent
      if (plan.layout) {
        const checkedLayout = validateLayout(plan.layout, snapshot.map)
        if (!checkedLayout.ok) {
          throw new AtlasError('invalid_layout', '迁移后的布局校验失败', checkedLayout.diagnostics)
        }
        nextLayout = checkedLayout.value
        nextLayoutAbsent = false
        files.set('layout.json', json(plan.layout))
      }
      const nextNotes: Record<string, string> = { ...snapshot.notes }
      for (const [nodeId, markdown] of Object.entries(plan.notes)) {
        const node = snapshot.map.nodes.find((n) => n.id === nodeId)
        if (node?.notePath) {
          files.set(node.notePath, markdown)
          nextNotes[nodeId] = markdown
        }
      }

      const candidatePlan = await buildCandidatePlan(
        port,
        req.mapId,
        base,
        snapshot.map,
        nextLayout,
        nextLayoutAbsent,
        nextNotes,
        files,
      )
      const mutations = await fileMutations(txPort, files)
      if (!mutations.length) {
        const clean: MapSnapshot = omitResources
          ? snapshot
          : { ...snapshot, resources: await materializeResources(port, req.mapId, snapshot.files, false) }
        return { migrated: false, changes: [], snapshot: clean }
      }

      let committedState:
        | { finalFiles: ReadFile[]; finalIdentities: Map<string, string>; committedFingerprint: string }
        | undefined
      try {
        const result = (await tx.commit(
          req.operationId,
          request,
          mutations,
          { operationId: req.operationId, changes: plan.changes },
          async () => {
            signal.throwIfAborted()
            const ok = await verifySnapshotFiles(port, req.mapId, snapshot.files, base.identities)
            if (!ok) throw new AtlasError('version_conflict', '提交前地图变化')
            if (base.layoutAbsent && !(await port.absent(mapPath(req.mapId, 'layout.json')))) {
              throw new AtlasError('version_conflict', '提交前地图新增了布局')
            }
            if (!(await port.absent(mapPath(req.mapId, PURGE_MANIFEST)))) {
              throw new AtlasError('purge_pending', '提交前地图开始永久删除')
            }
          },
          async (writtenVersions) => {
            signal.throwIfAborted()
            committedState = await buildCommittedState(
              port,
              req.mapId,
              candidatePlan,
              files,
              mutations,
              writtenVersions,
            )
            return {
              operationId: req.operationId,
              changes: plan.changes,
              committedFingerprint: committedState.committedFingerprint,
            }
          },
          { skipReplay: true },
        )) as { committedFingerprint: string; changes?: string[] }

        if (committedState && committedState.committedFingerprint === result.committedFingerprint) {
          const saved: MapSnapshot = {
            map: candidatePlan.nextMap,
            layout: candidatePlan.nextLayout,
            notes: candidatePlan.nextNotes,
            resources: await materializeResources(port, req.mapId, committedState.finalFiles, omitResources),
            files: committedState.finalFiles,
            fingerprint: committedState.committedFingerprint,
            writable: true,
            diagnostics: [],
            workspaceKey: port.workspaceKey,
          }
          cache.storeSnapshot(
            workspaceKey,
            req.mapId,
            saved,
            committedState.finalIdentities,
            candidatePlan.nextLayoutAbsent,
          )
          return { migrated: true, changes: result.changes ?? plan.changes, snapshot: saved }
        }
        cache.evictMap(workspaceKey, req.mapId)
        const meta = await readSnapshotWithMeta(port, req.mapId, false, { omitResources })
        if (meta.snapshot.fingerprint !== result.committedFingerprint) {
          throw new AtlasError('version_conflict', '迁移后出现外部修改')
        }
        cache.storeSnapshot(workspaceKey, req.mapId, meta.snapshot, meta.identities, meta.layoutAbsent)
        return { migrated: true, changes: result.changes ?? plan.changes, snapshot: meta.snapshot }
      } catch (e) {
        cache.evictMap(workspaceKey, req.mapId)
        throw e
      }
    },

    recoverMap,

    purgeMap,

    async purgeMaps(mapIds, version, beforeStart) {
      const ids = [...new Set(mapIds)]
      const wsKey = workspaceComparisonKey(workspaceKey)
      const libraryQueueKey = `${wsKey}\0__library__`
      const pre = await serializeMap(libraryQueueKey, async () => {
        const current = await storage.library.read()
        if (current.version !== version) {
          throw new AtlasError('version_conflict', '目录已变化，请重新载入后再删除')
        }
        if (
          ids.some(
            (id) =>
              !current.data.deletedMapIds?.includes(id) &&
              !current.data.purgingMapIds?.includes(id),
          )
        ) {
          throw new AtlasError('invalid_data', '只允许永久删除当前回收站中的导图')
        }
        const titles = { ...current.data.deletedMapTitles }
        for (const id of ids) {
          if (!titles[id]) {
            try {
              titles[id] = (await readSnapshot(port, id, false, { omitResources: true })).map.title
            } catch {
              // 已中断删除的旧记录仍按稳定ID展示。
            }
          }
        }
        await beforeStart?.()
        return storage.library.save(
          {
            ...current.data,
            deletedMapTitles: titles,
            purgingMapIds: [...new Set([...(current.data.purgingMapIds ?? []), ...ids])],
          },
          current.version,
        )
      })
      const deletedIds: string[] = []
      const failures: { id: string; message: string }[] = []
      for (const id of ids) {
        try {
          await serializeMap(`${wsKey}\0${id}`, () => purgeMap(id))
          deletedIds.push(id)
        } catch (e) {
          failures.push({ id, message: String(e) })
          if (signal.aborted) break
        }
      }
      const state = deletedIds.length
        ? await serializeMap(libraryQueueKey, () =>
            updateLibraryWithRetry(storage, (current) => {
              const purged = new Set([...(current.data.purgedMapIds ?? []), ...deletedIds])
              const orders = prunePurgedFromOrders(current.data, purged)
              const { rootMapOrder: _rootOrder, folderMapOrders: _folderOrders, ...baseLibrary } =
                current.data
              return {
                ...baseLibrary,
                ...orders,
                purgedMapIds: [...purged],
                deletedMapIds: current.data.deletedMapIds?.filter((id) => !purged.has(id)),
                purgingMapIds: current.data.purgingMapIds?.filter((id) => !purged.has(id)),
                deletedMapTitles: Object.fromEntries(
                  Object.entries(current.data.deletedMapTitles ?? {}).filter(([id]) => !purged.has(id)),
                ),
                mapFolders: Object.fromEntries(
                  Object.entries(current.data.mapFolders).filter(([id]) => !purged.has(id)),
                ),
              }
            }),
          )
        : pre
      return { deletedIds, failures, library: state }
    },

    cleanupCreate: (mapId, operationId, beforeLock) =>
      cleanupCreateWithPorts(
        unabortable.mapPort,
        unabortable.transactionPort(mapId),
        workspaceKey,
        mapId,
        operationId,
        Boolean(storage.fs.readOnly),
        signal,
        cache,
        beforeLock,
      ),

    releaseFailedCreate: (mapId, operationId, request, code) =>
      releaseFailedCreateWithPorts(
        unabortable.mapPort,
        unabortable.transactionPort(mapId),
        mapId,
        operationId,
        request,
        code,
        cache,
        workspaceKey,
      ),

    async cleanupOrphanAssets(mapId, expectedFingerprint, assetIds) {
      const snapshot = await readSnapshot(port, mapId, false, { omitResources: true })
      if (snapshot.fingerprint !== expectedFingerprint) {
        throw new AtlasError('version_conflict', '地图已变化，取消清理孤立图片')
      }
      const referencedIds = new Set<string>()
      for (const node of snapshot.map.nodes) {
        if (!node.notePath) continue
        const markdown = snapshot.notes[node.id] ?? ''
        const noteDir = posix.dirname(localPath(node.notePath))
        for (const href of collectLocalImageHrefs(markdown)) {
          try {
            const clean = decodeURIComponent(href.split(/[?#]/)[0])
            const rel = localPath(posix.join(noteDir, clean))
            if (rel.startsWith('assets/') && rel.endsWith('.image.json')) {
              referencedIds.add(rel.slice('assets/'.length, -'.image.json'.length))
            }
          } catch {
            // 忽略无法解码的非法引用
          }
        }
      }
      if (await port.absent(mapPath(mapId, 'assets'))) return { deletedAssetIds: [], skipped: [] }
      let entries: readonly { name: string; type: string }[] = []
      try {
        entries = port.listEntries ? await port.listEntries(mapId, 'assets') : []
      } catch (e) {
        if (isNotFoundError(e) || errorCode(e) === 'invalid_data') {
          return { deletedAssetIds: [], skipped: [] }
        }
        throw e
      }
      const targetFilter = assetIds ? new Set(assetIds) : undefined
      const txPort = unabortable.transactionPort(mapId)
      const deletedAssetIds: string[] = []
      const skipped: { id: string; reason: string }[] = []
      for (const entry of entries) {
        if (entry.type !== 'file') continue
        const matched = /^([A-Za-z0-9_-]{1,128})\.image\.json$/.exec(entry.name)
        if (!matched) continue
        const assetId = matched[1]
        if (targetFilter && !targetFilter.has(assetId)) continue
        if (referencedIds.has(assetId)) {
          skipped.push({ id: assetId, reason: 'in_use' })
          continue
        }
        const relPath = `assets/${entry.name}`
        const record = await txPort.read(relPath)
        if (!record) {
          skipped.push({ id: assetId, reason: 'not_found' })
          continue
        }
        try {
          const validated = await validateImage(JSON.parse(record.text))
          if (validated.id !== assetId) {
            skipped.push({ id: assetId, reason: 'invalid_identity' })
            continue
          }
        } catch {
          skipped.push({ id: assetId, reason: 'invalid_image' })
          continue
        }
        await txPort.remove(relPath, record.version)
        deletedAssetIds.push(assetId)
      }
      if (deletedAssetIds.length) cache.evictMap(workspaceKey, mapId)
      return { deletedAssetIds, skipped }
    },

    async compactRetired(keepRecent = 0) {
      const ids = await port.list()
      const retiredCreates: string[] = []
      const retiredPurges: string[] = []
      for (const id of ids) {
        if (!/^[A-Za-z0-9_-]+$/.test(id)) continue
        const placeholder = await (async () => {
          try {
            return await inspectCreatePlaceholder(port, id)
          } catch {
            return undefined
          }
        })()
        if (placeholder?.state === 'discarded') {
          retiredCreates.push(id)
          continue
        }
        if (
          !(await port.absent(mapPath(id, 'map.json'))) ||
          !(await port.absent(mapPath(id, ACTIVE_LOCK)))
        ) {
          continue
        }
        const txPort = unabortable.transactionPort(id)
        const purgeRecord = await txPort.read(PURGE_MANIFEST)
        if (!purgeRecord) continue
        let parsedPurge: { mapId?: string; state?: string; files?: { path: string }[] }
        try {
          parsedPurge = JSON.parse(purgeRecord.text)
        } catch {
          continue
        }
        if (parsedPurge.mapId !== id || parsedPurge.state !== 'completed') continue
        if (Array.isArray(parsedPurge.files)) {
          let allAbsent = true
          for (const f of parsedPurge.files) {
            if (!(await port.absent(mapPath(id, f.path)))) {
              allAbsent = false
              break
            }
          }
          if (!allAbsent) continue
        }
        if (port.listEntries) {
          const rootEntries = await port.listEntries(id, '.')
          const txEntries = await port.listEntries(id, '.transactions')
          const cleanRoot = rootEntries.every(
            (e) => e.type === 'directory' && ['.transactions', 'notes', 'assets'].includes(e.name),
          )
          const cleanTx =
            txEntries.length === 1 && txEntries[0].name === 'purge.json' && txEntries[0].type === 'file'
          if (!cleanRoot || !cleanTx) continue
          if (
            rootEntries.some((e) => e.name === 'notes') &&
            (await port.listEntries(id, 'notes')).some((e) => e.type !== 'directory')
          ) {
            continue
          }
          if (
            rootEntries.some((e) => e.name === 'assets') &&
            (await port.listEntries(id, 'assets')).some((e) => e.type !== 'directory')
          ) {
            continue
          }
        }
        retiredPurges.push(id)
      }
      const candidates = [
        ...retiredCreates.map((id) => ({ kind: 'create' as const, id })),
        ...retiredPurges.map((id) => ({ kind: 'purge' as const, id })),
      ].sort((a, b) => a.id.localeCompare(b.id))
      const targets =
        keepRecent > 0 ? candidates.slice(0, Math.max(0, candidates.length - keepRecent)) : candidates
      if (!targets.length) return { compactedIds: [], library: await storage.library.read() }
      const targetCreates = targets.filter((t) => t.kind === 'create').map((t) => t.id)
      const targetPurges = targets.filter((t) => t.kind === 'purge').map((t) => t.id)
      const nextLibrary = await updateLibraryWithRetry(storage, (current) => {
        const purged = new Set([...(current.data.purgedMapIds ?? []), ...targetPurges])
        const retiredCreateIds = [
          ...new Set([...(current.data.retiredCreateIds ?? []), ...targetCreates]),
        ]
        const orders = prunePurgedFromOrders(current.data, purged)
        const { rootMapOrder: _r, folderMapOrders: _f, ...base } = current.data
        return {
          ...base,
          ...orders,
          ...(retiredCreateIds.length ? { retiredCreateIds } : {}),
          ...(purged.size ? { purgedMapIds: [...purged] } : {}),
          deletedMapIds: current.data.deletedMapIds?.filter((id) => !purged.has(id)),
          purgingMapIds: current.data.purgingMapIds?.filter((id) => !purged.has(id)),
          deletedMapTitles: Object.fromEntries(
            Object.entries(current.data.deletedMapTitles ?? {}).filter(([id]) => !purged.has(id)),
          ),
          mapFolders: Object.fromEntries(
            Object.entries(current.data.mapFolders).filter(([id]) => !purged.has(id)),
          ),
        }
      })
      const compactedIds: string[] = []
      for (const target of targets) {
        const marker =
          target.kind === 'create' ? '.transactions/discarded-create.json' : PURGE_MANIFEST
        const txPort = unabortable.transactionPort(target.id)
        const record = await txPort.read(marker)
        if (record) {
          await txPort.remove(marker, record.version)
          compactedIds.push(target.id)
          cache.evictMap(workspaceKey, target.id, { includeReceipts: true })
        }
      }
      return { compactedIds, library: nextLibrary }
    },

    async commitToolTransaction<T>(
      mapId: string,
      owner: string,
      operationId: string,
      request: string,
      mutations: Mutation[],
      result: unknown,
      verify: () => Promise<void>,
      finalize?: (writtenVersions: ReadonlyMap<string, string | null>) => Promise<T>,
      commitOpts?: { skipReplay?: boolean },
    ): Promise<T> {
      const txPort = unabortable.transactionPort(mapId)
      const tx = new Transactions(txPort, owner)
      try {
        return (await tx.commit(
          operationId,
          request,
          mutations,
          result,
          verify,
          finalize,
          commitOpts,
        )) as T
      } finally {
        // 任何经工具层触发的写入/回退均在提交点自动逐出共享仓储缓存。
        cache.evictMap(workspaceKey, mapId, { includeReceipts: true })
      }
    },

    evict(mapId, opts) {
      cache.evictMap(workspaceKey, mapId, opts)
    },
  }
}

export function createDshMapRepository(
  ctx: Context,
  scope: WorkspaceFileScope,
  signal: AbortSignal,
  policy?: SandboxExecutionPolicy,
  cache: MapRepositoryCache = defaultRepositoryCache,
): MapRepository {
  const storage = createAtlasStorage(createDshWorkspaceFs(ctx, scope, signal, policy))
  const unabortableStorage = createAtlasStorage(
    createDshWorkspaceFs(ctx, scope, new AbortController().signal, policy),
  )
  return createMapRepository(storage, {
    unabortableStorage,
    cache,
    signal,
    sessionId: String(scope.sessionId ?? ''),
  })
}
