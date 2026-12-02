import { z } from 'zod'
import { idSchema } from '../shared/validate-map.ts'
import { layoutSchema, validateLayout } from '../shared/validate-layout.ts'
import { imageAssetSchema, validateImage } from '../shared/image-resource.ts'
import { digest, canonicalJson, fingerprint } from '../shared/fingerprint.ts'
import { migrateLegacyLayout, planLegacyMapMigration } from '../shared/legacy-migrate.ts'
import { collectLocalImageHrefs, manualPlotDelta } from '../shared/note-markdown.ts'
import { isValidNormalizedPlot } from '../shared/note-visual.ts'
import { workspaceComparisonKey, normalizeNotePathKey } from '../shared/workspace-path.ts'
import type { KnowledgeMap, MapLayout, MapSnapshot, ReadFile } from '../shared/map-types.ts'
import { candidate } from './tools/candidate.ts'
import { transactionPort } from './tools/storage.ts'
import { recoverMap } from './recover-map.ts'
import { Transactions, type TransactionPort, type Mutation } from './transaction.ts'
import {
  AtlasError,
  DATA_ROOT,
  SNAPSHOT_CONCURRENCY,
  createHostFiles,
  localPath,
  mapPath,
  readNodeResources,
  readSnapshot,
  readSnapshotWithMeta,
  resolveImageAsset,
  resolveNoteAssetPath,
  runBounded,
  type MapFilePort,
} from './map-files.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'

export const editSchema = z.discriminatedUnion('kind', [
  z.strictObject({kind:z.literal('details'),nodeId:idSchema,title:z.string().trim().min(1),summary:z.string(),markdown:z.string(),images:z.array(imageAssetSchema)}),
  z.strictObject({kind:z.literal('layout'),viewId:idSchema,layout:layoutSchema.shape.views.element}),
])
export type Edit = z.infer<typeof editSchema>
export const commitEditSchema = z.strictObject({op:z.literal('commitEdit'),mapId:idSchema,expectedWorkspaceKey:z.string().min(1),expectedFingerprint:z.string().min(1),operationId:idSchema,removedPlots:z.array(idSchema).max(256).optional(),omitResources:z.boolean().optional(),edit:editSchema})
export type EditRequest = z.infer<typeof commitEditSchema>
export const editStatusSchema = z.strictObject({op:z.literal('editStatus'),mapId:idSchema,expectedWorkspaceKey:z.string().min(1),operationId:idSchema,requestDigest:z.string().regex(/^[a-f0-9]{64}$/),omitResources:z.boolean().optional()})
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
export type EditStatusResult = {state:'committed'|'absent';snapshot:MapSnapshot;committedFingerprint?:string}

// 仅本宿主会话中保留从完整快照读出的原路径，UI 不接收任意写入路径。
type PlotChanges = { operationId: string; request: string; removed: [string, string][]; restored: string[] }
type EditMemory = { fingerprint: string; paths: Map<string, string>; plots: Map<string, string>; pending?: PlotChanges }
const MAX_NOTE_PATHS = 128
const notePaths = new Map<string, EditMemory>()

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

const MAX_VERIFIED_SNAPSHOTS = 16
const verifiedSnapshots = new Map<string, VerifiedSnapshotEntry>()

const MAX_MEMORY_RECEIPTS = 256
const memoryReceipts = new Map<string, MemoryReceiptEntry>()

const snapshotCacheKey = (workspaceRoot: string, mapId: string) =>
  `${workspaceComparisonKey(workspaceRoot)}\0${mapId}`

const memoryReceiptKey = (workspaceRoot: string, mapId: string, operationId: string) =>
  `${workspaceComparisonKey(workspaceRoot)}\0${mapId}\0${operationId}`

function touchEditMemory(key: string, memory: EditMemory) {
  notePaths.delete(key)
  notePaths.set(key, memory)
  while (notePaths.size > MAX_NOTE_PATHS) notePaths.delete(notePaths.keys().next().value!)
}

export function storeVerifiedSnapshot(
  workspaceRoot: string,
  mapId: string,
  snapshot: MapSnapshot,
  identities: Map<string, string>,
  layoutAbsent: boolean,
) {
  if (snapshot.writable === false || snapshot.diagnostics?.length || !snapshot.fingerprint) return
  const key = snapshotCacheKey(workspaceRoot, mapId)
  const liteSnapshot: MapSnapshot = Object.keys(snapshot.resources).length
    ? { ...snapshot, resources: Object.create(null) }
    : snapshot
  verifiedSnapshots.delete(key)
  verifiedSnapshots.set(key, {
    key,
    snapshot: liteSnapshot,
    identities: new Map(identities),
    layoutAbsent,
  })
  while (verifiedSnapshots.size > MAX_VERIFIED_SNAPSHOTS) {
    verifiedSnapshots.delete(verifiedSnapshots.keys().next().value!)
  }
}

export async function verifySnapshotFiles(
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

export async function getVerifiedSnapshot(
  port: MapFilePort,
  workspaceRoot: string,
  mapId: string,
): Promise<VerifiedSnapshotEntry | null> {
  if (!port.verify) return null
  const key = snapshotCacheKey(workspaceRoot, mapId)
  const entry = verifiedSnapshots.get(key)
  if (!entry) return null
  const [activeAbsent, purgeAbsent, layoutStillAbsent] = await Promise.all([
    port.absent(mapPath(mapId, '.transactions/active.json')),
    port.absent(mapPath(mapId, '.transactions/purge.json')),
    entry.layoutAbsent ? port.absent(mapPath(mapId, 'layout.json')) : Promise.resolve(true),
  ])
  if (!activeAbsent || !purgeAbsent || (entry.layoutAbsent && !layoutStillAbsent)) {
    verifiedSnapshots.delete(key)
    return null
  }
  const ok = await verifySnapshotFiles(port, mapId, entry.snapshot.files, entry.identities)
  if (!ok) {
    verifiedSnapshots.delete(key)
    return null
  }
  verifiedSnapshots.delete(key)
  verifiedSnapshots.set(key, entry)
  return entry
}

export async function getOrReadVerifiedSnapshot(
  port: MapFilePort,
  workspaceRoot: string,
  mapId: string,
): Promise<VerifiedSnapshotEntry> {
  const cached = await getVerifiedSnapshot(port, workspaceRoot, mapId)
  if (cached) return cached
  const meta = await readSnapshotWithMeta(port, mapId, false, { omitResources: true })
  storeVerifiedSnapshot(workspaceRoot, mapId, meta.snapshot, meta.identities, meta.layoutAbsent)
  return {
    key: snapshotCacheKey(workspaceRoot, mapId),
    snapshot: meta.snapshot,
    identities: meta.identities,
    layoutAbsent: meta.layoutAbsent,
  }
}

export async function readMapWithConditional(
  port: MapFilePort,
  workspaceRoot: string,
  mapId: string,
  options?: { omitResources?: boolean; ifNoneMatch?: string },
): Promise<MapSnapshot | { notModified: true; fingerprint: string }> {
  if (options?.ifNoneMatch) {
    const cached = await getVerifiedSnapshot(port, workspaceRoot, mapId)
    if (cached && cached.snapshot.fingerprint === options.ifNoneMatch) {
      return { notModified: true, fingerprint: cached.snapshot.fingerprint }
    }
  }
  const meta = await readSnapshotWithMeta(port, mapId, true, { omitResources: options?.omitResources })
  storeVerifiedSnapshot(workspaceRoot, mapId, meta.snapshot, meta.identities, meta.layoutAbsent)
  if (options?.ifNoneMatch && meta.snapshot.fingerprint && meta.snapshot.fingerprint === options.ifNoneMatch) {
    return { notModified: true, fingerprint: meta.snapshot.fingerprint }
  }
  return meta.snapshot
}

export function recordMemoryReceipt(
  workspaceRoot: string,
  mapId: string,
  operationId: string,
  requestDigest: string,
  committedFingerprint: string,
) {
  const key = memoryReceiptKey(workspaceRoot, mapId, operationId)
  memoryReceipts.delete(key)
  memoryReceipts.set(key, {
    key,
    requestDigest,
    committedFingerprint,
    createdAt: Date.now(),
  })
  while (memoryReceipts.size > MAX_MEMORY_RECEIPTS) {
    memoryReceipts.delete(memoryReceipts.keys().next().value!)
  }
}

export function lookupMemoryReceipt(
  workspaceRoot: string,
  mapId: string,
  operationId: string,
  requestDigest: string,
): { committedFingerprint: string } | undefined {
  const key = memoryReceiptKey(workspaceRoot, mapId, operationId)
  const entry = memoryReceipts.get(key)
  if (!entry) return undefined
  if (entry.requestDigest !== requestDigest) {
    throw new AtlasError('operation_conflict', '同一operationId不能用于不同请求')
  }
  memoryReceipts.delete(key)
  memoryReceipts.set(key, entry)
  return { committedFingerprint: entry.committedFingerprint }
}

export function evictMapCaches(
  workspaceRoot: string,
  mapId: string,
  options?: { includeReceipts?: boolean },
) {
  const wsKey = workspaceComparisonKey(workspaceRoot)
  verifiedSnapshots.delete(`${wsKey}\0${mapId}`)
  if (options?.includeReceipts) {
    const prefix = `${wsKey}\0${mapId}\0`
    for (const key of [...memoryReceipts.keys()]) {
      if (key.startsWith(prefix)) memoryReceipts.delete(key)
    }
  }
}

export function evictEditMemory(workspaceRoot: string, mapId: string) {
  const targetWs = workspaceComparisonKey(workspaceRoot)
  for (const key of [...notePaths.keys()]) {
    try {
      const [wsKey, id] = JSON.parse(key) as [string, string]
      if (wsKey === targetWs && id === mapId) notePaths.delete(key)
    } catch { /* ignore malformed key */ }
  }
  evictMapCaches(workspaceRoot, mapId, { includeReceipts: true })
}

function acceptEditMemory(memory: EditMemory | undefined, operationId: string, request: string, fingerprintValue: string) {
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
const noteKey=(scope:WorkspaceFileScope,mapId:string)=>JSON.stringify([workspaceComparisonKey(scope.workspaceRoot),mapId,scope.sessionId])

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

export async function editStatus(ctx:Context,scope:WorkspaceFileScope,req:EditStatusRequest,signal:AbortSignal):Promise<EditStatusResult> {
  const port=createHostFiles(ctx,scope,signal)
  const readOnly:TransactionPort={
    read:async path=>{const full=mapPath(req.mapId,path);if(await port.absent(full))return null;const record=await port.read(full,req.mapId);return {text:new TextDecoder('utf-8',{fatal:true}).decode(record.bytes),version:record.version}},
    put:async()=>{throw new AtlasError('permission_denied','回执查询不写入')},
    remove:async()=>{throw new AtlasError('permission_denied','回执查询不删除')},
  }
  let receipt = await new Transactions(readOnly,crypto.randomUUID()).replay(req.operationId,req.requestDigest) as {committedFingerprint?:string}|undefined
  if (!receipt) {
    receipt = lookupMemoryReceipt(scope.workspaceRoot, req.mapId, req.operationId, req.requestDigest)
  }
  const verified = await getOrReadVerifiedSnapshot(port, scope.workspaceRoot, req.mapId)
  const snapshot: MapSnapshot = req.omitResources
    ? verified.snapshot
    : {
        ...verified.snapshot,
        resources: await materializeResources(port, req.mapId, verified.snapshot.files, false),
      }
  if(receipt && snapshot.fingerprint!==receipt.committedFingerprint)throw new AtlasError('version_conflict','该操作已提交，但磁盘已有后续版本；本地副本保留')
  const memory=notePaths.get(noteKey(scope,req.mapId))
  if (memory) touchEditMemory(noteKey(scope, req.mapId), memory)
  if (receipt) acceptEditMemory(memory, req.operationId, req.requestDigest, snapshot.fingerprint)
  return {state:receipt?'committed':'absent',snapshot,committedFingerprint:receipt?.committedFingerprint}
}

export function overlayFiles(port: MapFilePort, mapId: string, files: Map<string,string|null>): MapFilePort {
  const prefixLen = mapPath(mapId,'map.json').length - 'map.json'.length
  const relative = (path:string) => path.slice(prefixLen)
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
    absent: async path =>
      path === mapPath(mapId,'.transactions/active.json')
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

export async function fileMutations(port: TransactionPort, files: Map<string,string|null>): Promise<Mutation[]> {
  const result:Mutation[]=[]
  for(const [path,after] of files) {const before=await port.read(path);if((before?.text??null)!==after)result.push({path,before,after})}
  return result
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

export async function commitEdit(ctx:Context,scope:WorkspaceFileScope,req:EditRequest,policy:SandboxExecutionPolicy,signal:AbortSignal) {
  if(new TextEncoder().encode(JSON.stringify(req)).length>24*1024*1024)throw new AtlasError('resource_too_large','请求超过 24 MiB')
  const { omitResources, ...canonicalReq } = req
  const port=createHostFiles(ctx,scope,signal,policy), txPort=transactionPort(ctx,scope,req.mapId,policy)
  const tx=new Transactions(txPort,crypto.randomUUID()), request=await digest(canonicalJson(canonicalReq))

  // 若存在未完结保存锁，先在串行队列内自动尝试一次安全无损恢复；仅损坏/冲突锁才抛 recovery_required。
  if (!(await port.absent(mapPath(req.mapId, '.transactions/active.json')))) {
    const recovered = await recoverMap(
      ctx,
      scope,
      {
        op: 'recoverMap',
        mapId: req.mapId,
        expectedWorkspaceKey: req.expectedWorkspaceKey,
        mode: 'safe',
        omitResources: true,
      },
      policy,
      signal,
    )
    evictMapCaches(scope.workspaceRoot, req.mapId)
    if (recovered.outcome === 'manual_unlock_required') {
      throw new AtlasError(
        'recovery_required',
        recovered.message,
        (recovered.affectedPaths ?? []).map((p) => ({
          path: p,
          code: 'recovery_required',
          message: recovered.message,
        })),
      )
    }
  }

  // 重放检查：先查磁盘回执（自动检测 active.json），未命中再查单文件进程内回执。
  let replay = await tx.replay(req.operationId,request) as {committedFingerprint:string}|undefined
  if (!replay) {
    replay = lookupMemoryReceipt(scope.workspaceRoot, req.mapId, req.operationId, request)
  }
  if(replay) {
    const verified = await getOrReadVerifiedSnapshot(port, scope.workspaceRoot, req.mapId)
    const snapshot: MapSnapshot = omitResources
      ? verified.snapshot
      : {
          ...verified.snapshot,
          resources: await materializeResources(port, req.mapId, verified.snapshot.files, false),
        }
    if(snapshot.fingerprint!==replay.committedFingerprint)throw new AtlasError('version_conflict','该操作已保存，但随后出现外部修改，请重新读取')
    acceptEditMemory(notePaths.get(noteKey(scope, req.mapId)), req.operationId, request, snapshot.fingerprint)
    return { operationId: req.operationId, noChange: false, ...replay, snapshot }
  }

  const base = await getOrReadVerifiedSnapshot(port, scope.workspaceRoot, req.mapId)
  const snapshot = base.snapshot
  if(snapshot.fingerprint!==req.expectedFingerprint)throw new AtlasError('version_conflict','地图已变化，保留本地修改')
  const memoryKey=noteKey(scope,req.mapId)
  let memory=notePaths.get(memoryKey)
  if(!memory || memory.fingerprint!==snapshot.fingerprint){memory={fingerprint:snapshot.fingerprint,paths:new Map(),plots:new Map()}}
  touchEditMemory(memoryKey, memory)
  for(const n of snapshot.map.nodes)if(n.notePath)memory.paths.set(n.id,n.notePath)

  const plotChanges: PlotChanges = { operationId: req.operationId, request, removed: [], restored: [] }
  const files=new Map<string,string|null>(), json=(v:unknown)=>JSON.stringify(v,null,2)+'\n'
  let nextMap: KnowledgeMap = snapshot.map
  let nextLayout: MapLayout | undefined = snapshot.layout
  let nextLayoutAbsent = base.layoutAbsent
  let nextNotes: Record<string, string> = snapshot.notes

  if(req.edit.kind==='details') {
    const e=req.edit, node=snapshot.map.nodes.find(n=>n.id===e.nodeId)
    if(!node) throw new AtlasError('invalid_data','节点不存在')
    const delta = manualPlotDelta(snapshot.notes[e.nodeId] ?? '', e.markdown)
    const removals = new Set(req.removedPlots ?? [])
    if (!delta || removals.size !== delta.removed.length || delta.removed.some(([id]) => !removals.has(id)))
      throw new AtlasError('invalid_data', '手动编辑只能移动或显式删除已存在的图表')
    const key = (id: string) => JSON.stringify([e.nodeId, id])
    for (const [id, raw] of delta.restored) {
      if (memory.plots.get(key(id)) !== await digest(raw))
        throw new AtlasError('invalid_data', '只能撤销当前会话已保存的整图删除')
      plotChanges.restored.push(key(id))
    }
    for (const [id, raw] of delta.removed) plotChanges.removed.push([key(id), await digest(raw)])
    const proposal=candidate(snapshot,[{op:'update_node',nodeId:e.nodeId,fields:{title:e.title,summary:e.summary}},e.markdown?{op:'set_note',nodeId:e.nodeId,markdown:e.markdown}:{op:'remove_note',nodeId:e.nodeId}])
    const note=proposal.map.nodes.find(n=>n.id===e.nodeId)!
    if(e.markdown && !node.notePath && memory.paths.has(e.nodeId))note.notePath=memory.paths.get(e.nodeId)
    if(note.notePath && snapshot.map.nodes.some(n=>n.id!==e.nodeId && n.notePath && normalizeNotePathKey(n.notePath)===normalizeNotePathKey(note.notePath!)))throw new AtlasError('invalid_data','原笔记路径已被其他节点占用')
    nextMap = proposal.map
    nextNotes = { ...snapshot.notes, [e.nodeId]: e.markdown }
    if(JSON.stringify(proposal.map)!==JSON.stringify(snapshot.map))files.set('map.json',json(proposal.map))
    if(note.notePath) {
      // 恢复旧路径或首次创建时不接管磁盘上的未知文件。
      if(!node.notePath && await txPort.read(note.notePath))throw new AtlasError('version_conflict','笔记目标已有文件，保留本地内容')
      if(!node.notePath || e.markdown !== (snapshot.notes[e.nodeId] ?? '')) files.set(note.notePath,e.markdown)
    } else if(node.notePath) files.set(node.notePath,null)
    let total=0
    const seen=new Set<string>()
    for(const raw of e.images) {
      const asset=await validateImage(raw)
      if(seen.has(asset.id))throw new AtlasError('invalid_data','重复图片 ID')
      seen.add(asset.id)
      const path=`assets/${asset.id}.image.json`
      if(!e.markdown.includes(asset.id+'.image.json'))throw new AtlasError('invalid_data','不保存正文未使用的新增图片')
      const existing=await txPort.read(path), content=json(asset)
      if(existing) {const prior=await validateImage(JSON.parse(existing.text));if(JSON.stringify(prior)!==JSON.stringify(asset))throw new AtlasError('operation_conflict','图片 ID 已被其他内容占用')}
      if(!existing) {
        total+=asset.byteLength
        if(total>16*1024*1024)throw new AtlasError('resource_too_large','单次新增图片超过 16 MiB')
        files.set(path,content)
      }
    }
  } else {
    if (req.removedPlots?.length) throw new AtlasError('invalid_data', '布局请求不能包含图表删除')
    const e=req.edit,view=snapshot.map.views.find(v=>v.id===e.viewId)
    if(!view || e.layout.viewId!==e.viewId || e.layout.nodes.some(n=>!view.occurrences.some(o=>o.nodeId===n.nodeId)) || e.layout.groups.some(g=>!view.groups.some(x=>x.id===g.groupId)))throw new AtlasError('invalid_data','布局目标越界')
    if(!e.layout.mode || e.layout.nodes.length!==view.occurrences.length || e.layout.groups.length!==view.groups.length)throw new AtlasError('invalid_data','布局必须包含完整目标视图')
    const normalizedExisting = migrateLegacyLayout(snapshot.layout, snapshot.map).layout
    const others = (normalizedExisting?.views ?? []).filter(v => v.viewId !== e.viewId).map(v => ({ ...v, mode: v.mode ?? 'vertical' }))
    const candidateLayout: MapLayout = { schemaVersion: 2, mapId: snapshot.map.id, views: [...others, e.layout] }
    const checkedLayout = validateLayout(candidateLayout, snapshot.map)
    if (!checkedLayout.ok) throw new AtlasError('invalid_layout', '布局文件校验失败', checkedLayout.diagnostics)
    nextLayout = checkedLayout.value
    nextLayoutAbsent = false
    files.set('layout.json', json(candidateLayout))
  }

  // 在内存中完成候选集与新指纹前置校验，不再执行冗余全图 readSnapshot。
  const plan = await buildCandidatePlan(port, req.mapId, base, nextMap, nextLayout, nextLayoutAbsent, nextNotes, files)

  // 先创建资源，再发布引用这份资源的正文。
  const ordered=new Map([...files].sort(([a],[b])=>Number(b.endsWith('.image.json'))-Number(a.endsWith('.image.json'))))
  const mutations=await fileMutations(txPort,ordered)
  for(const change of mutations)if(change.before && !snapshot.files.some(f=>f.path===mapPath(req.mapId,change.path)))throw new AtlasError('version_conflict','新文件目标已被外部占用')
  if(!mutations.length) {
    const cleanSnapshot: MapSnapshot = omitResources
      ? snapshot
      : { ...snapshot, resources: await materializeResources(port, req.mapId, snapshot.files, false) }
    return {operationId:req.operationId,committedFingerprint:cleanSnapshot.fingerprint,snapshot:cleanSnapshot,noChange:true}
  }

  const changedFullPaths = new Set(mutations.map((m) => mapPath(req.mapId, m.path)))
  const encoder = new TextEncoder()

  // 写入后构建最终 files/identities，并用并发轻量 verify 复核全部未改动文件。
  const buildCommittedState = async (writtenVersions: ReadonlyMap<string, string | null>) => {
    const finalFiles: ReadFile[] = []
    const finalIdentities = new Map<string, string>(plan.plannedIdentities)
    for (const planned of plan.plannedFiles) {
      if (!changedFullPaths.has(planned.path)) {
        finalFiles.push(planned)
        continue
      }
      const rel = planned.path.slice(mapPath(req.mapId, 'map.json').length - 'map.json'.length)
      const afterText = ordered.get(rel)
      if (afterText === null || afterText === undefined) continue
      const isAsset = planned.path.startsWith(`${DATA_ROOT}/${req.mapId}/assets/`)
      let version = writtenVersions.get(rel) ?? ''
      if (port.verify) {
        const checked = await port.verify(planned.path, req.mapId, isAsset)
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
    const untouchedOk = await verifySnapshotFiles(port, req.mapId, finalFiles, finalIdentities, changedFullPaths)
    if (!untouchedOk) {
      throw new AtlasError('version_conflict', '候选以外文件在保存期间变化')
    }
    if (plan.nextLayoutAbsent && !(await port.absent(mapPath(req.mapId, 'layout.json')))) {
      throw new AtlasError('version_conflict', '保存期间外部新增了布局文件')
    }
    const committedFingerprint = await fingerprint(finalFiles)
    return { finalFiles, finalIdentities, committedFingerprint }
  }

  // 单文件快速路径：仅改纯 layout.json 或仅更新既有 notes/<id>.md 时走单次原生原子条件写 + 内存回执。
  const [only] = mutations
  const isSingleFileFastPath =
    mutations.length === 1 &&
    only.after !== null &&
    !only.path.endsWith('.image.json') &&
    (only.path === 'layout.json' || (only.path.endsWith('.md') && only.before !== null))

  memory.pending = plotChanges

  if (isSingleFileFastPath) {
    signal.throwIfAborted()
    const [activeAbsent, purgeAbsent] = await Promise.all([
      port.absent(mapPath(req.mapId, '.transactions/active.json')),
      port.absent(mapPath(req.mapId, '.transactions/purge.json')),
    ])
    if (!activeAbsent) throw new AtlasError('recovery_required', '地图存在活动或待恢复操作，暂不开放')
    if (!purgeAbsent) throw new AtlasError('purge_pending', '地图正在永久删除或已删除；请在回收站重试未完成的删除')
    const targetFullPath = mapPath(req.mapId, only.path)
    const expectedBaseVersion = snapshot.files.find((f) => f.path === targetFullPath)?.version ?? null
    if ((only.before?.version ?? null) !== expectedBaseVersion) {
      evictMapCaches(scope.workspaceRoot, req.mapId)
      throw new AtlasError('version_conflict', `文件变化：${only.path}`)
    }
    try {
      const writtenVersion = await txPort.put(only.path, only.after!, only.before?.version ?? null)
      const [activeStillAbsent, purgeStillAbsent] = await Promise.all([
        port.absent(mapPath(req.mapId, '.transactions/active.json')),
        port.absent(mapPath(req.mapId, '.transactions/purge.json')),
      ])
      if (!activeStillAbsent) throw new AtlasError('recovery_required', '保存期间地图出现并发事务')
      if (!purgeStillAbsent) throw new AtlasError('purge_pending', '保存期间地图开始永久删除')
      const { finalFiles, finalIdentities, committedFingerprint } = await buildCommittedState(
        new Map([[only.path, writtenVersion ?? '']]),
      )
      acceptEditMemory(memory, req.operationId, request, committedFingerprint)
      recordMemoryReceipt(scope.workspaceRoot, req.mapId, req.operationId, request, committedFingerprint)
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
      storeVerifiedSnapshot(scope.workspaceRoot, req.mapId, saved, finalIdentities, plan.nextLayoutAbsent)
      return { operationId: req.operationId, noChange: false, committedFingerprint, snapshot: saved }
    } catch (e) {
      evictMapCaches(scope.workspaceRoot, req.mapId)
      throw e
    }
  }

  // 多文件完整事务路径：保留完整前后镜像回滚，使用并发轻量 verify 替代冗余全图 readSnapshot。
  let committedState: { finalFiles: ReadFile[]; finalIdentities: Map<string, string>; committedFingerprint: string } | undefined
  try {
    const result = await tx.commit(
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
        if (!(await port.absent(mapPath(req.mapId, '.transactions/purge.json')))) {
          throw new AtlasError('purge_pending', '提交前地图开始永久删除')
        }
      },
      async (writtenVersions) => {
        signal.throwIfAborted()
        committedState = await buildCommittedState(writtenVersions)
        return { operationId: req.operationId, noChange: false, committedFingerprint: committedState.committedFingerprint }
      },
      { skipReplay: true },
    ) as { committedFingerprint: string }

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
      storeVerifiedSnapshot(scope.workspaceRoot, req.mapId, saved, committedState.finalIdentities, plan.nextLayoutAbsent)
      return { ...result, snapshot: saved }
    }
    const meta = await readSnapshotWithMeta(port, req.mapId, false, { omitResources })
    if (meta.snapshot.fingerprint !== result.committedFingerprint) {
      evictMapCaches(scope.workspaceRoot, req.mapId)
      throw new AtlasError('version_conflict', '保存后出现外部修改')
    }
    storeVerifiedSnapshot(scope.workspaceRoot, req.mapId, meta.snapshot, meta.identities, meta.layoutAbsent)
    return { ...result, snapshot: meta.snapshot }
  } catch (e) {
    evictMapCaches(scope.workspaceRoot, req.mapId)
    throw e
  }
}

export async function migrateLegacyMap(
  ctx: Context,
  scope: WorkspaceFileScope,
  req: MigrateLegacyRequest,
  policy: SandboxExecutionPolicy,
  signal: AbortSignal,
): Promise<{ migrated: boolean; changes: string[]; snapshot: MapSnapshot }> {
  const { omitResources, ...canonicalReq } = req
  const port = createHostFiles(ctx, scope, signal, policy)
  const txPort = transactionPort(ctx, scope, req.mapId, policy)
  const tx = new Transactions(txPort, crypto.randomUUID())
  const request = await digest(canonicalJson(canonicalReq))
  const replay = await tx.replay(req.operationId, request) as { committedFingerprint: string; changes?: string[] } | undefined
  if (replay) {
    const snapshot = await readSnapshot(port, req.mapId, false, { omitResources })
    if (snapshot.fingerprint !== replay.committedFingerprint)
      throw new AtlasError('version_conflict', '旧格式迁移已完成，但磁盘已有后续版本')
    return { migrated: true, changes: replay.changes ?? [], snapshot }
  }

  const snapshot = await readSnapshot(port, req.mapId, false, { omitResources: true })
  if (snapshot.fingerprint !== req.expectedFingerprint)
    throw new AtlasError('version_conflict', '地图已变化，取消旧格式自动迁移')

  const plan = planLegacyMapMigration(snapshot, isValidNormalizedPlot)
  if (!plan.needsMigration) {
    const clean = omitResources ? snapshot : await readSnapshot(port, req.mapId)
    return { migrated: false, changes: [], snapshot: clean }
  }

  const files = new Map<string, string | null>()
  const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'
  if (plan.layout) {
    files.set('layout.json', json(plan.layout))
  }
  for (const [nodeId, markdown] of Object.entries(plan.notes)) {
    const node = snapshot.map.nodes.find(n => n.id === nodeId)
    if (node?.notePath) files.set(node.notePath, markdown)
  }

  const proposal = await readSnapshot(overlayFiles(port, req.mapId, files), req.mapId, false, { omitResources: true })
  const mutations = await fileMutations(txPort, files)
  if (!mutations.length) {
    const clean = omitResources ? snapshot : await readSnapshot(port, req.mapId)
    return { migrated: false, changes: [], snapshot: clean }
  }

  const livePort = overlayFiles(port, req.mapId, new Map())
  evictMapCaches(scope.workspaceRoot, req.mapId)
  try {
    const result = await tx.commit(
      req.operationId,
      request,
      mutations,
      { operationId: req.operationId, changes: plan.changes },
      async () => {
        signal.throwIfAborted()
        if ((await readSnapshot(livePort, req.mapId, false, { omitResources: true })).fingerprint !== req.expectedFingerprint)
          throw new AtlasError('version_conflict', '提交前地图变化')
      },
      async () => {
        signal.throwIfAborted()
        const after = await readSnapshot(livePort, req.mapId, false, { omitResources: true })
        const changedPaths = new Set(mutations.map(change => mapPath(req.mapId, change.path)))
        if (after.files.length !== proposal.files.length || proposal.files.some(expected => {
          const actual = after.files.find(f => f.path === expected.path)
          return !actual || actual.digest !== expected.digest || (!changedPaths.has(expected.path) && actual.version !== expected.version && expected.version !== 'candidate')
        }))
          throw new AtlasError('version_conflict', '迁移期间存在并发修改')
        return { operationId: req.operationId, changes: plan.changes, committedFingerprint: after.fingerprint }
      },
      { skipReplay: true },
    ) as { committedFingerprint: string; changes?: string[] }

    const savedMeta = await readSnapshotWithMeta(port, req.mapId, false, { omitResources })
    if (savedMeta.snapshot.fingerprint !== result.committedFingerprint)
      throw new AtlasError('version_conflict', '迁移后出现外部修改')
    storeVerifiedSnapshot(scope.workspaceRoot, req.mapId, savedMeta.snapshot, savedMeta.identities, savedMeta.layoutAbsent)
    return { migrated: true, changes: result.changes ?? plan.changes, snapshot: savedMeta.snapshot }
  } catch (e) {
    evictMapCaches(scope.workspaceRoot, req.mapId)
    throw e
  }
}
