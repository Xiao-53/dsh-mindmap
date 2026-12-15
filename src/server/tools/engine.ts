import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { DRAFT_NOTES_SUBDIR, extractDslTopic } from '../../shared/draft-paths.ts'
import { formatAtlasDsl, orderViewsCanonical } from '../../shared/dsl.ts'
import { digest } from '../../shared/fingerprint.ts'
import type { LibraryState } from '../../shared/library.ts'
import type { Diagnostic } from '../../shared/map-types.ts'
import { sameWorkspaceKey, workspaceComparisonKey } from '../../shared/workspace-path.ts'
import { defaultRepositoryCache, fileMutations, overlayFiles, type MapRepository } from '../map-repository.ts'
import { AtlasError, errorCode, inspectCreatePlaceholder, listMapHeaders, mapPath, readSnapshot, type MapFilePort } from '../map-files.ts'
import { serializeMap } from '../map-queue.ts'
import { readAuthoringGuides } from '../prompts/authoring.ts'
import { CommitError, Transactions, type TransactionPort } from '../transaction.ts'
import type { DraftPort, SavedDslDraft } from './draft-storage.ts'
import {
  compileApplyProposal,
  compileCreateProposal,
  withWarningFields,
} from './proposal-compiler.ts'
import { applySchema, cleanupCreateSchema, createSchema, guideSchema, listSchema, previewSchema, readSchema } from './schemas.ts'

export { guideSchema, listSchema }

export interface ToolErrorExtra {
  draftDir?: string
  draftFile?: string
  notesDir?: string
  previewToken?: string
  expectedFingerprint?: string
  affectedIds?: string[]
  removals?: string[]
}

export type DraftErrorContext = ToolErrorExtra

export class AtlasToolError extends Error {
  status: string
  code: string
  diagnostics: Diagnostic[]
  draftDir?: string
  draftFile?: string
  notesDir?: string
  previewToken?: string
  expectedFingerprint?: string
  affectedIds?: string[]
  removals?: string[]
  constructor(status: string, message: string, diagnostics: Diagnostic[] = [], extra?: ToolErrorExtra) {
    super(
      JSON.stringify({
        status,
        message,
        diagnostics,
        ...(extra?.draftDir ? { draftDir: extra.draftDir } : {}),
        ...(extra?.draftFile ? { draftFile: extra.draftFile } : {}),
        ...(extra?.notesDir ? { notesDir: extra.notesDir } : {}),
        ...(extra?.previewToken ? { previewToken: extra.previewToken } : {}),
        ...(extra?.expectedFingerprint ? { expectedFingerprint: extra.expectedFingerprint } : {}),
        ...(extra?.affectedIds ? { affectedIds: extra.affectedIds } : {}),
        ...(extra?.removals ? { removals: extra.removals } : {}),
      }),
    )
    this.name = 'AtlasToolError'
    this.status = status
    this.code = status
    this.diagnostics = diagnostics
    this.draftDir = extra?.draftDir
    this.draftFile = extra?.draftFile
    this.notesDir = extra?.notesDir
    this.previewToken = extra?.previewToken
    this.expectedFingerprint = extra?.expectedFingerprint
    this.affectedIds = extra?.affectedIds
    this.removals = extra?.removals
  }
}

export type AtlasToolName =
  | 'atlas_guide'
  | 'atlas_list'
  | 'atlas_read'
  | 'atlas_create'
  | 'atlas_preview'
  | 'atlas_apply'
  | 'atlas_cleanup_create'

export interface AtlasToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export interface AtlasToolDef {
  name: AtlasToolName
  schema: z.ZodType
  description: string
  annotations: AtlasToolAnnotations
}

export const ATLAS_TOOLS: readonly AtlasToolDef[] = [
  {
    name: 'atlas_guide',
    schema: guideSchema,
    description: '按需读取思维导图创作手册（topics 可选 create / edit / plots，支持一次读取多个主题）。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_list',
    schema: listSchema,
    description: '列出当前工作区有效思维导图（自动忽略 .drafts/ 草稿目录）。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_read',
    schema: readSchema,
    description: '只读读取思维导图：返回整图或按 viewIds 筛选的视图级局部 DSL、分页笔记、稳定版本指纹与建议草稿目录；沿 nextCursor 读取剩余笔记。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_create',
    schema: createSchema,
    description: '创建通用思维导图：传轻量 Markdown DSL（自动存草稿并返回草稿路径）或已修正的 dslFile；长正文经 notesDir 提供；operationId 可选。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_preview',
    schema: previewSchema,
    description: '只读预览整图或 viewIds 视图级局部 DSL、notesDir、removeNoteIds 或 insertNote 变更及删除影响，不写盘，返回 previewToken。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_apply',
    schema: applySchema,
    description: '条件提交变更（支持整图或 viewIds 局部 DSL、notesDir、removeNoteIds 或侧栏右键 insertNote），默认静默升级旧格式；遇删除直接返回 removals 与 previewToken 供二次确认，operationId 可选。',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_cleanup_create',
    schema: cleanupCreateSchema,
    description: '用户要求清理时，清理 atlas_list.incompleteCreates 中的指定记录并作废原创建请求。拒绝完整地图、未知内容、活动事务与 .drafts/ 目录。',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
] as const

export interface AtlasToolEnv {
  workspaceRoot: string
  readOnly: boolean
  assertWritableWorkspace?(): void | Promise<void>
  signal: AbortSignal
  repository?: MapRepository
  port: MapFilePort
  drafts: DraftPort
  readLibrary(): Promise<LibraryState>
  transactionPort(mapId: string): TransactionPort
  releaseFailedCreate(mapId: string, operationId: string, request: string, code: string): Promise<boolean>
  cleanupCreate(mapId: string, operationId: string): Promise<unknown>
  requestApproval?(reason: string, toolName: AtlasToolName): Promise<boolean>
}

interface PreviewEntry {
  workspace: string
  mapId: string
  fingerprint: string
  request: string
  removals: string[]
  approved: boolean
  createdAt: number
}

const PREVIEW_TTL_MS = 15 * 60 * 1000
const MAX_PREVIEWS = 128

const hash = (value: unknown) => digest(new TextEncoder().encode(JSON.stringify(value)))

function generateAutoOperationId(): string {
  return `auto-${randomUUID().replaceAll('-', '').slice(0, 16)}`
}

function allocateAutoMapId(topic: string, takenLower: ReadonlySet<string>): string {
  const asciiSlug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '')
  const prefix = asciiSlug ? `map-${asciiSlug}` : 'map'
  for (let attempt = 0; attempt < 32; attempt++) {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
    const candidate = `${prefix}-${suffix}`
    if (!takenLower.has(candidate.toLowerCase())) return candidate
  }
  return `map-${randomUUID().replaceAll('-', '').slice(0, 16)}`
}

function extractDiagnostics(e: unknown): Diagnostic[] {
  if (e && typeof e === 'object' && 'diagnostics' in e && Array.isArray((e as { diagnostics: unknown }).diagnostics)) {
    return (e as { diagnostics: Diagnostic[] }).diagnostics
  }
  return []
}

export function toolErrorOrRethrowCancellation(e: unknown, signal: AbortSignal, extra?: ToolErrorExtra): AtlasToolError {
  if (e instanceof AtlasToolError) return e
  if (signal?.aborted) {
    // 仅安全回滚可以还原取消原因，清理或恢复失败仍须报告实际错误。
    const reason = e instanceof CommitError && e.code === 'failed_rolled_back' ? e.cause : e
    if (
      !(reason instanceof AtlasError || reason instanceof AtlasToolError || reason instanceof CommitError) &&
      (reason === signal.reason || (reason instanceof Error && reason.name === 'AbortError'))
    ) throw reason
  }
  return new AtlasToolError(errorCode(e), e instanceof Error ? e.message : String(e), extractDiagnostics(e), extra)
}

function formatSaveReceipt(
  kind: 'create' | 'apply',
  totalNodes: number,
  totalNoted: number,
  written: number,
  removed: number,
) {
  let summary: string
  if (kind === 'create') {
    summary =
      written > 0
        ? `思维导图已创建（本次写入 ${written} 篇正文，当前共 ${totalNoted}/${totalNodes} 节点含正文）`
        : `思维导图已创建（共 ${totalNodes} 节点，暂未提交正文）`
  } else {
    const parts: string[] = []
    if (written > 0) parts.push(`本次写入 ${written} 篇正文`)
    if (removed > 0) parts.push(`本次清空 ${removed} 篇正文`)
    parts.push(`当前共 ${totalNoted}/${totalNodes} 节点含正文`)
    summary = `变更已保存（${parts.join('，')}）`
  }
  return {
    nodeCount: totalNodes,
    notesCount: totalNoted,
    ...(written > 0 ? { notesWrittenCount: written } : {}),
    ...(removed > 0 ? { notesRemovedCount: removed } : {}),
    summary,
  }
}

export class AtlasToolEngine {
  private readonly owner = randomUUID()
  private readonly previews = new Map<string, PreviewEntry>()

  private prunePreviews() {
    const now = Date.now()
    for (const [k, v] of this.previews) if (now - v.createdAt > PREVIEW_TTL_MS) this.previews.delete(k)
    while (this.previews.size >= MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value!)
  }

  private createPreviewToken(entry: Omit<PreviewEntry, 'approved' | 'createdAt'>): string {
    this.prunePreviews()
    const token = randomUUID()
    this.previews.set(token, {
      ...entry,
      approved: false,
      createdAt: Date.now(),
    })
    return token
  }

  async execute(name: AtlasToolName, raw: unknown, env: AtlasToolEnv): Promise<any> {
    try {
      if (name === 'atlas_guide') {
        const args = guideSchema.parse(raw)
        return readAuthoringGuides(args.topics)
      }
      const parsed = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
      const lockId =
        name === 'atlas_create'
          ? typeof parsed.operationId === 'string' && parsed.operationId.length > 0
            ? 'map-' + (await hash({ operationId: parsed.operationId })).slice(0, 32)
            : '__auto_create__'
          : typeof parsed.mapId === 'string'
            ? parsed.mapId
            : ''
      return await serializeMap(`${workspaceComparisonKey(env.workspaceRoot)}\0${lockId}`, () =>
        this.invoke(name, raw, env),
      )
    } catch (e) {
      throw toolErrorOrRethrowCancellation(e, env.signal)
    }
  }

  private async invoke(name: AtlasToolName, raw: unknown, env: AtlasToolEnv): Promise<any> {
    const { port, drafts, signal } = env
    signal?.throwIfAborted()
    if (name === 'atlas_list') {
      listSchema.parse(raw)
      const library = (await env.readLibrary()).data
      const retired = new Set([...(library.purgedMapIds ?? []), ...(library.retiredCreateIds ?? [])])
      const listing = env.repository
        ? await env.repository.listMapHeaders(new Set(), retired)
        : await listMapHeaders(port, new Set(), retired)
      const deleted = [...(library.deletedMapIds ?? []), ...(library.purgedMapIds ?? [])]
      return {
        status: 'success',
        maps: listing.maps.filter(m => !deleted.includes(m.id)),
        diagnostics: listing.diagnostics.filter(d => !retired.has(d.path.split('/')[1])),
        incompleteCreates: listing.incompleteCreates,
      }
    }
    if (name === 'atlas_cleanup_create') {
      const args = cleanupCreateSchema.parse(raw)
      if (env.readOnly) throw new AtlasError('permission_denied', '只读会话不能清理创建记录')
      await env.assertWritableWorkspace?.()
      if (env.requestApproval) {
        const approved = await env.requestApproval(
          `清理未完成创建 ${args.mapId}，作废原请求 ${args.operationId}；不会删除完整地图。`,
          name,
        )
        if (!approved) throw new AtlasError('approval_required', '清理未获宿主授权')
        await env.assertWritableWorkspace?.()
      }
      return env.cleanupCreate(args.mapId, args.operationId)
    }

    const args: any = (
      name === 'atlas_read'
        ? readSchema
        : name === 'atlas_create'
          ? createSchema
          : name === 'atlas_preview'
            ? previewSchema
            : applySchema
    ).parse(raw)

    // 只读权限前置校验：确保只读模式下绝不向 .drafts/ 写入任何草稿文件。
    if (name === 'atlas_create' || name === 'atlas_apply') {
      if (env.readOnly) throw new AtlasError('permission_denied', '当前会话为只读')
      await env.assertWritableWorkspace?.()
    }

    const libraryState = (await env.readLibrary()).data

    // ── atlas_create ────────────────────────────────────────────────────
    if (name === 'atlas_create') {
      if (args.dsl !== undefined && args.dslFile !== undefined) {
        throw new AtlasError('invalid_data', '不能同时指定 dsl 与 dslFile')
      }
      if (args.dsl === undefined && args.dslFile === undefined) {
        throw new AtlasError('invalid_data', '创建导图必须提供 dsl 或 dslFile')
      }

      const hasExplicitOpId = typeof args.operationId === 'string' && args.operationId.length > 0
      const operationId: string = hasExplicitOpId ? args.operationId : generateAutoOperationId()

      let explicitMapId: string | undefined
      if (hasExplicitOpId) {
        explicitMapId = 'map-' + (await hash({ operationId })).slice(0, 32)
        if (libraryState.deletedMapIds?.includes(explicitMapId) || libraryState.purgedMapIds?.includes(explicitMapId)) {
          throw new AtlasError('map_deleted', '导图已在回收站')
        }
        if (libraryState.retiredCreateIds?.includes(explicitMapId)) {
          throw new AtlasError('create_discarded', '此创建请求已被清理并作废；如需重新创建，请使用新的operationId')
        }
      }

      const readDsl = args.dslFile !== undefined ? await drafts.readDslFile(args.dslFile) : undefined
      const readNotes = args.notesDir !== undefined ? await drafts.readNotesDir(args.notesDir) : undefined
      const dslText = args.dsl ?? readDsl!.text
      const notes = readNotes?.notes ?? {}
      const topic = extractDslTopic(dslText, 'untitled')

      let mapId: string
      if (explicitMapId) {
        mapId = explicitMapId
      } else {
        const existingDirs = await port.list()
        const takenLower = new Set<string>([
          ...existingDirs.map(id => id.toLowerCase()),
          ...(libraryState.deletedMapIds ?? []).map(id => id.toLowerCase()),
          ...(libraryState.purgedMapIds ?? []).map(id => id.toLowerCase()),
          ...(libraryState.retiredCreateIds ?? []).map(id => id.toLowerCase()),
        ])
        mapId = allocateAutoMapId(topic, takenLower)
      }

      const txPort = env.transactionPort(mapId)
      const tx = new Transactions(txPort, this.owner)
      if (await txPort.read('.transactions/discarded-create.json')) {
        throw new AtlasError('create_discarded', '此创建请求已被清理并作废；如需重新创建，请使用新的operationId')
      }

      const request = await hash({ kind: 'create', dslText, notes })

      if (hasExplicitOpId) {
        const replay = await tx.replay(operationId, request)
        if (replay !== undefined) return replay

        const reservationPath = `.transactions/${operationId}/reservation.json`
        const reservation = await txPort.read(reservationPath)
        if (reservation && reservation.text !== request) {
          throw new AtlasError('operation_conflict', '创建请求ID已用于其他内容')
        }
        const failed = await txPort.read(`.transactions/${operationId}/failed.json`)
        if (failed) {
          const record = JSON.parse(failed.text)
          if (!record || record.kind !== 'failed_create' || record.operationId !== operationId || record.request !== request) {
            throw new AtlasError('operation_conflict', '失败创建请求ID已用于其他内容或记录无效')
          }
        }
      }

      // 传行内 dsl 时先自动落盘到草稿目录并建 notes/，校验失败时返回 draftFile 供局部修复后用 dslFile 重试。
      let savedDraft: SavedDslDraft | undefined
      if (args.dsl !== undefined) {
        savedDraft = await drafts.saveDslDraft(topic, args.dsl, undefined, readNotes?.draftDir)
      }

      const finalDraftDir = savedDraft?.draftDir ?? readDsl!.draftDir
      const finalNotesDir = readNotes?.notesDir ?? savedDraft?.notesDir ?? `${finalDraftDir}/${DRAFT_NOTES_SUBDIR}`
      const createDraftMeta = {
        draftDir: finalDraftDir,
        ...(savedDraft ? { draftFile: savedDraft.draftFile } : readDsl ? { draftFile: readDsl.draftFile } : {}),
        notesDir: finalNotesDir,
      }
      const reservationPath = `.transactions/${operationId}/reservation.json`

      try {
        const proposal = await compileCreateProposal({
          mapId,
          dslText,
          notes,
          hasNotesDir: args.notesDir !== undefined,
        })

        const overlay = overlayFiles(port, mapId, proposal.files)
        await readSnapshot(overlay, mapId)

        let reservationReady = false
        try {
          if (await txPort.read('.transactions/discarded-create.json')) {
            throw new AtlasError('create_discarded', '创建请求已被清理并作废，停止占位')
          }
          const latestReservation = await txPort.read(reservationPath)
          if (latestReservation && latestReservation.text !== request) {
            throw new AtlasError('operation_conflict', '创建请求ID已用于其他内容')
          }
          if ((await port.list()).includes(mapId)) {
            const placeholder = await inspectCreatePlaceholder(port, mapId)
            if (
              !placeholder ||
              placeholder.state === 'discarded' ||
              placeholder.state === 'cleanup_pending' ||
              placeholder.operationId !== operationId ||
              placeholder.request !== request
            ) {
              throw new AtlasError('unknown_directory', '不接管已有未知目录、已清理或非空创建目录')
            }
          }
          signal?.throwIfAborted()
          reservationReady = true
          if (!latestReservation) await txPort.put(reservationPath, request, null)

          const mutations = await fileMutations(txPort, proposal.files)
          const result = withWarningFields(
            {
              status: 'success',
              operationId,
              mapId,
              affectedIds: proposal.affectedIds,
              draftDir: finalDraftDir,
              notesDir: finalNotesDir,
              ...formatSaveReceipt(
                'create',
                proposal.map.nodes.length,
                proposal.writtenNotesCount,
                proposal.writtenNotesCount,
                0,
              ),
            },
            proposal.warningReport,
          )
          const verifyCreate = async () => {
            signal?.throwIfAborted()
            if (await txPort.read('.transactions/discarded-create.json')) {
              throw new AtlasError('create_discarded', '创建请求已被清理并作废，停止提交')
            }
            if (!(await port.absent(mapPath(mapId, 'map.json')))) {
              throw new AtlasError('version_conflict', '创建目标已存在')
            }
          }
          const finalizeCreate = async () => ({
            ...result,
            fingerprint: (
              await readSnapshot(
                { ...port, absent: async path => (path === mapPath(mapId, '.transactions/active.json') ? true : port.absent(path)) },
                mapId,
              )
            ).fingerprint,
          })
          if (env.repository) {
            return await env.repository.commitToolTransaction(
              mapId,
              this.owner,
              operationId,
              request,
              mutations,
              result,
              verifyCreate,
              finalizeCreate,
            )
          }
          try {
            return await tx.commit(
              operationId,
              request,
              mutations,
              result,
              verifyCreate,
              finalizeCreate,
            )
          } finally {
            defaultRepositoryCache.evictMap(env.workspaceRoot, mapId, { includeReceipts: true })
          }
        } catch (e) {
          if (reservationReady && errorCode(e) !== 'recovery_required') {
            try {
              if (!(await env.releaseFailedCreate(mapId, operationId, request, errorCode(e)))) {
                throw new Error('发现未知内容或活动状态，保留创建资料')
              }
            } catch (cleanup) {
              throw new AtlasError(errorCode(e), String(e), [
                ...extractDiagnostics(e),
                { path: mapPath(mapId, '.'), code: 'cleanup_incomplete', message: `创建清理未完成，原资料保留：${String(cleanup)}` },
              ])
            }
          }
          throw e
        }
      } catch (e) {
        throw toolErrorOrRethrowCancellation(e, signal, createDraftMeta)
      }
    }

    const mapId: string = args.mapId
    if (libraryState.deletedMapIds?.includes(mapId) || libraryState.purgedMapIds?.includes(mapId)) {
      throw new AtlasError('map_deleted', '导图已在回收站')
    }

    const txPort = env.transactionPort(mapId)
    const tx = new Transactions(txPort, this.owner)
    if (await txPort.read('.transactions/discarded-create.json')) {
      throw new AtlasError('create_discarded', '此创建请求已被清理并作废；如需重新创建，请使用新的operationId')
    }

    // ── atlas_read（严格只读，支持视图级局部 DSL 读取）────────────────────
    if (name === 'atlas_read') {
      const snapshot = await readSnapshot(port, mapId)
      const requestedViewIds =
        Array.isArray(args.viewIds) && args.viewIds.length > 0 ? [...new Set<string>(args.viewIds)] : undefined
      const allOrderedViews = orderViewsCanonical(snapshot.map)
      const allViewIds = allOrderedViews.map(v => v.id)
      if (requestedViewIds) {
        const existingViewSet = new Set(allViewIds)
        const missingViews = requestedViewIds.filter(id => !existingViewSet.has(id))
        if (missingViews.length > 0) {
          throw new AtlasError(
            'invalid_data',
            `请求的视图 ID 不存在：${missingViews.join(', ')}。有效视图 ID：${allViewIds.join(', ')}`,
          )
        }
      }
      const includedViewIds = requestedViewIds
        ? allOrderedViews.filter(v => requestedViewIds.includes(v.id)).map(v => v.id)
        : allViewIds

      const selected = snapshot.map.nodes.filter(
        n =>
          (!args.nodeIds || args.nodeIds.includes(n.id)) &&
          (!requestedViewIds ||
            snapshot.map.views.some(
              v =>
                requestedViewIds.includes(v.id) &&
                (v.centerNodeId === n.id || v.occurrences.some(o => o.nodeId === n.id)),
            )) &&
          (!args.query ||
            [n.title, n.summary, snapshot.notes[n.id]]
              .join(' ')
              .toLowerCase()
              .includes(args.query.toLowerCase())),
      )
      const selector = await hash({ nodeIds: args.nodeIds, viewIds: requestedViewIds, query: args.query })
      let offset = 0
      if (args.cursor) {
        let cursor
        try {
          cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString())
        } catch {
          throw new AtlasError('invalid_cursor', '分页游标无效')
        }
        if (
          cursor.version !== snapshot.fingerprint ||
          cursor.selector !== selector ||
          cursor.mapId !== mapId ||
          !sameWorkspaceKey(cursor.workspace, env.workspaceRoot)
        ) {
          throw new AtlasError('cursor_expired', '地图或筛选变化，请重新读取')
        }
        offset = cursor.offset
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > selected.length) {
          throw new AtlasError('invalid_cursor', '分页位置无效')
        }
      }
      const page = selected.slice(offset, offset + 10)
      const suggestedDraftDir = await drafts.suggestDraftDir(snapshot.map.title)
      return {
        status: 'success',
        mapId,
        title: snapshot.map.title,
        dsl: requestedViewIds
          ? formatAtlasDsl(snapshot.map, { viewIds: includedViewIds })
          : formatAtlasDsl(snapshot.map),
        dslScope: requestedViewIds ? 'partial' : 'full',
        includedViewIds,
        ...(requestedViewIds ? { allViewIds } : {}),
        notes: Object.fromEntries(page.map(n => [n.id, snapshot.notes[n.id]])),
        fingerprint: snapshot.fingerprint,
        notesTotal: selected.length,
        nextCursor:
          offset + 10 < selected.length
            ? Buffer.from(
                JSON.stringify({
                  version: snapshot.fingerprint,
                  selector,
                  mapId,
                  workspace: env.workspaceRoot,
                  offset: offset + 10,
                }),
              ).toString('base64url')
            : null,
        suggestedDraftDir,
      }
    }

    // ── atlas_preview / atlas_apply ─────────────────────────────────────
    const hasDsl = args.dsl !== undefined
    const hasDslFile = args.dslFile !== undefined
    const hasNotesDir = args.notesDir !== undefined
    const removeNoteIds: string[] = Array.isArray(args.removeNoteIds) ? [...new Set<string>(args.removeNoteIds)] : []
    const hasRemoveNotes = removeNoteIds.length > 0
    const hasInsertNote = args.insertNote !== undefined
    const scopedViewIds: string[] | undefined =
      Array.isArray(args.viewIds) && args.viewIds.length > 0 ? [...new Set<string>(args.viewIds)] : undefined

    if (hasDsl && hasDslFile) {
      throw new AtlasError('invalid_data', '不能同时指定 dsl 与 dslFile')
    }
    if (hasInsertNote && (hasDsl || hasDslFile || hasNotesDir || hasRemoveNotes || scopedViewIds)) {
      throw new AtlasError('invalid_data', 'insertNote 不能与 dsl、dslFile、viewIds、notesDir 或 removeNoteIds 同时使用')
    }
    if (scopedViewIds && !hasDsl && !hasDslFile) {
      throw new AtlasError('invalid_data', 'viewIds 仅可与 dsl 或 dslFile 配合使用')
    }
    if (!hasDsl && !hasDslFile && !hasNotesDir && !hasRemoveNotes && !hasInsertNote) {
      throw new AtlasError('invalid_data', '至少提供 dsl、dslFile、notesDir、removeNoteIds 或 insertNote 之一')
    }

    const readDsl = hasDslFile ? await drafts.readDslFile(args.dslFile) : undefined
    const readNotes = hasNotesDir ? await drafts.readNotesDir(args.notesDir) : undefined
    const dslText = hasDsl ? (args.dsl as string) : readDsl?.text
    const notesUpdates = readNotes?.notes

    const hasExplicitOpId = name === 'atlas_apply' && typeof args.operationId === 'string' && args.operationId.length > 0
    const operationId: string = hasExplicitOpId ? args.operationId : generateAutoOperationId()

    const request = await hash({
      kind: 'apply',
      mapId,
      expectedFingerprint: args.expectedFingerprint,
      viewIds: scopedViewIds ?? null,
      dslText: dslText ?? null,
      notes: notesUpdates ?? null,
      removeNoteIds,
      insertNote: args.insertNote ?? null,
    })

    if (name === 'atlas_apply' && hasExplicitOpId) {
      const replay = await tx.replay(operationId, request)
      if (replay !== undefined) return replay
    }

    const snapshot = await readSnapshot(port, mapId)

    const buildDraftMeta = (saved?: SavedDslDraft): { draftDir?: string; draftFile?: string; notesDir?: string } => {
      const meta: { draftDir?: string; draftFile?: string; notesDir?: string } = {}
      if (saved) {
        meta.draftDir = saved.draftDir
        meta.draftFile = saved.draftFile
        meta.notesDir = readNotes?.notesDir ?? saved.notesDir
      } else if (readDsl || readNotes) {
        const dir = readDsl?.draftDir ?? readNotes!.draftDir
        meta.draftDir = dir
        if (readDsl) meta.draftFile = readDsl.draftFile
        meta.notesDir = readNotes?.notesDir ?? `${dir}/${DRAFT_NOTES_SUBDIR}`
      }
      return meta
    }

    // 初始版本冲突属于提交前置拒绝，先于行内草稿落盘拦截，避免白建新草稿目录并覆盖真实 notesDir。
    if (snapshot.fingerprint !== args.expectedFingerprint) {
      const existingDraftMeta = buildDraftMeta()
      throw toolErrorOrRethrowCancellation(
        new AtlasError('version_conflict', '地图变化，请重新读取'),
        signal,
        Object.keys(existingDraftMeta).length ? existingDraftMeta : undefined,
      )
    }

    // 仅在非只读 atlas_apply 传行内 dsl 时自动落盘草稿；已有合法 notesDir 时优先同目录 createIfAbsent 写入。
    let savedDraft: SavedDslDraft | undefined
    if (name === 'atlas_apply' && hasDsl) {
      savedDraft = await drafts.saveDslDraft(
        extractDslTopic(args.dsl, snapshot.map.title),
        args.dsl,
        undefined,
        readNotes?.draftDir,
      )
    }

    const draftMeta = buildDraftMeta(savedDraft)
    const errorDraftMeta = Object.keys(draftMeta).length ? draftMeta : undefined

    const resultDraftMeta: { draftDir?: string; notesDir?: string } = {}
    if (draftMeta.draftDir) resultDraftMeta.draftDir = draftMeta.draftDir
    if (draftMeta.notesDir) resultDraftMeta.notesDir = draftMeta.notesDir

    try {

      const proposal = await compileApplyProposal({
        snapshot,
        dslText,
        viewIds: scopedViewIds,
        notesUpdates,
        hasNotesDir,
        removeNoteIds,
        insertNote: args.insertNote,
      })

      if (proposal.newAnchoredPath && (await txPort.read(proposal.newAnchoredPath))) {
        throw new AtlasError('version_conflict', '笔记目标已被占用，原文件已保留')
      }

      if (proposal.noChange) {
        if (name === 'atlas_preview') {
          const token = this.createPreviewToken({
            workspace: env.workspaceRoot,
            mapId,
            fingerprint: snapshot.fingerprint,
            request: proposal.previewRequestHash,
            removals: [],
          })
          return {
            status: 'preview',
            previewToken: token,
            affectedIds: [],
            removals: [],
            noChange: true,
            summary: '内容与当前导图一致，无需变更',
          }
        }
        return {
          status: 'success',
          operationId,
          mapId,
          affectedIds: [],
          fingerprint: snapshot.fingerprint,
          noChange: true,
          ...resultDraftMeta,
          summary: '内容与当前导图一致，无需变更',
        }
      }

      const overlay = overlayFiles(port, mapId, proposal.files)
      await readSnapshot(overlay, mapId)

      if (name === 'atlas_preview') {
        const token = this.createPreviewToken({
          workspace: env.workspaceRoot,
          mapId,
          fingerprint: snapshot.fingerprint,
          request: proposal.previewRequestHash,
          removals: proposal.removals,
        })
        return withWarningFields(
          {
            status: 'preview',
            previewToken: token,
            affectedIds: proposal.affectedIds,
            removals: proposal.removals,
            summary: '候选已校验，尚未保存',
          },
          proposal.warningReport,
        )
      }

      // 两步删除确认：首次触发删除时直接签发 previewToken 并随 removals 返回，免去额外 atlas_preview 往返。
      if (proposal.removals.length > 0) {
        const preview = args.previewToken ? this.previews.get(args.previewToken) : undefined
        const validPreview =
          preview &&
          Date.now() - preview.createdAt <= PREVIEW_TTL_MS &&
          sameWorkspaceKey(preview.workspace, env.workspaceRoot) &&
          preview.mapId === mapId &&
          preview.fingerprint === snapshot.fingerprint &&
          preview.request === proposal.previewRequestHash

        const previewRequired = () => {
          const token = this.createPreviewToken({
            workspace: env.workspaceRoot,
            mapId,
            fingerprint: snapshot.fingerprint,
            request: proposal.previewRequestHash,
            removals: proposal.removals,
          })
          return new AtlasToolError(
            'preview_required',
            '删除影响须确认：请核对 removals 后携带本次返回的 previewToken 再次调用 atlas_apply 提交',
            [],
            {
              ...draftMeta,
              previewToken: token,
              expectedFingerprint: snapshot.fingerprint,
              affectedIds: proposal.affectedIds,
              removals: proposal.removals,
            },
          )
        }
        if (!validPreview) throw previewRequired()
        if (!preview.approved && env.requestApproval) {
          const approved = await env.requestApproval('删除影响：' + proposal.removals.join('、'), name)
          if (!approved) throw new AtlasError('approval_required', '删除未获宿主授权')
          await env.assertWritableWorkspace?.()
          if (Date.now() - preview.createdAt > PREVIEW_TTL_MS) throw previewRequired()
          preview.approved = true
        }
      }

      const mutations = await fileMutations(txPort, proposal.files)
      if (
        proposal.newAnchoredPath &&
        !mutations.some(item => item.path === proposal.newAnchoredPath && item.before === null)
      ) {
        throw new AtlasError('version_conflict', '笔记目标已被占用，原文件已保留')
      }

      const totalNoted = proposal.map.nodes.filter(n => Boolean(n.notePath)).length
      const result = withWarningFields(
        {
          status: 'success',
          operationId,
          mapId,
          affectedIds: proposal.affectedIds,
          ...resultDraftMeta,
          ...formatSaveReceipt(
            'apply',
            proposal.map.nodes.length,
            totalNoted,
            proposal.writtenNotesCount,
            proposal.removedNotesCount,
          ),
        },
        proposal.warningReport,
      )

      const verifyApply = async () => {
        signal?.throwIfAborted()
        if (await txPort.read('.transactions/discarded-create.json')) {
          throw new AtlasError('create_discarded', '创建请求已被清理并作废，停止提交')
        }
        const live = await readSnapshot(
          { ...port, absent: async path => (path === mapPath(mapId, '.transactions/active.json') ? true : port.absent(path)) },
          mapId,
        )
        if (live.fingerprint !== snapshot.fingerprint) {
          throw new AtlasError('version_conflict', '提交前版本变化')
        }
      }
      const finalizeApply = async () => ({
        ...result,
        fingerprint: (
          await readSnapshot(
            { ...port, absent: async path => (path === mapPath(mapId, '.transactions/active.json') ? true : port.absent(path)) },
            mapId,
          )
        ).fingerprint,
      })
      const saved = env.repository
        ? await env.repository.commitToolTransaction(
            mapId,
            this.owner,
            operationId,
            request,
            mutations,
            result,
            verifyApply,
            finalizeApply,
          )
        : await (async () => {
            try {
              return await tx.commit(
                operationId,
                request,
                mutations,
                result,
                verifyApply,
                finalizeApply,
              )
            } finally {
              defaultRepositoryCache.evictMap(env.workspaceRoot, mapId, { includeReceipts: true })
            }
          })()
      if (args.previewToken) this.previews.delete(args.previewToken)
      return saved
    } catch (e) {
      throw toolErrorOrRethrowCancellation(e, signal, errorDraftMeta)
    }
  }
}
