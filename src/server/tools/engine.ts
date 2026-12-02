import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { DRAFT_NOTES_SUBDIR, extractDslTopic } from '../../shared/draft-paths.ts'
import { assertNoteTargetNodes, diffMapToChanges, formatAtlasDsl, parseAtlasDsl } from '../../shared/dsl.ts'
import { digest } from '../../shared/fingerprint.ts'
import { fillLayout } from '../../shared/layout.ts'
import { planLegacyMapMigration } from '../../shared/legacy-migrate.ts'
import type { LibraryState } from '../../shared/library.ts'
import type { Diagnostic, MapSnapshot } from '../../shared/map-types.ts'
import { isValidNormalizedPlot } from '../../shared/note-visual.ts'
import { insertAnchoredNote } from '../../shared/note-position.ts'
import { validateMap } from '../../shared/validate-map.ts'
import { normalizeNotePathKey, sameWorkspaceKey, workspaceComparisonKey } from '../../shared/workspace-path.ts'
import { defaultRepositoryCache, fileMutations, overlayFiles, type MapRepository } from '../map-repository.ts'
import { AtlasError, errorCode, inspectCreatePlaceholder, listMapHeaders, mapPath, readSnapshot, type MapFilePort } from '../map-files.ts'
import { serializeMap } from '../map-queue.ts'
import { Transactions, type TransactionPort } from '../transaction.ts'
import { candidate, validateCandidatePlots } from './candidate.ts'
import type { DraftPort, SavedDslDraft } from './draft-storage.ts'
import { applySchema, cleanupCreateSchema, createSchema, guideSchema, listSchema, previewSchema, readSchema } from './schemas.ts'
import { readAuthoringGuides } from '../prompts/authoring.ts'
import { buildCreateInspectionContext, buildInspectionContext, collectToolWarnings, withWarningFields } from './warnings.ts'

export { guideSchema, listSchema }

export interface DraftErrorContext {
  draftDir?: string
  draftFile?: string
  notesDir?: string
}

export class AtlasToolError extends Error {
  status: string
  code: string
  diagnostics: Diagnostic[]
  draftDir?: string
  draftFile?: string
  notesDir?: string
  constructor(status: string, message: string, diagnostics: Diagnostic[] = [], draft?: DraftErrorContext) {
    super(
      JSON.stringify({
        status,
        message,
        diagnostics,
        ...(draft?.draftDir ? { draftDir: draft.draftDir } : {}),
        ...(draft?.draftFile ? { draftFile: draft.draftFile } : {}),
        ...(draft?.notesDir ? { notesDir: draft.notesDir } : {}),
      }),
    )
    this.name = 'AtlasToolError'
    this.status = status
    this.code = status
    this.diagnostics = diagnostics
    this.draftDir = draft?.draftDir
    this.draftFile = draft?.draftFile
    this.notesDir = draft?.notesDir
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
    description: '只读读取思维导图：返回实时转译的轻量 Markdown DSL、分页笔记、稳定版本指纹与建议草稿目录；沿 nextCursor 读取剩余笔记。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_create',
    schema: createSchema,
    description: '创建通用思维导图：传轻量 Markdown DSL（自动存为 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建 notes/ 目录）或已修正的 dslFile；节点长正文通过 notesDir 原生 Markdown 文件提供。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_preview',
    schema: previewSchema,
    description: '只读预览轻量 DSL、notesDir、removeNoteIds 或 insertNote 变更及删除影响，不写盘，返回 previewToken。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_apply',
    schema: applySchema,
    description: '条件提交最小变更（支持 dsl 自动建草稿、dslFile、notesDir、removeNoteIds 或侧栏右键 insertNote），默认在同一次原子事务中静默升级旧格式。删除须先经 atlas_preview 取得 previewToken；相同请求重试复用 operationId。',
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

const text = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const hash = (value: unknown) => digest(new TextEncoder().encode(JSON.stringify(value)))

function extractDiagnostics(e: unknown): Diagnostic[] {
  if (e && typeof e === 'object' && 'diagnostics' in e && Array.isArray((e as { diagnostics: unknown }).diagnostics)) {
    return (e as { diagnostics: Diagnostic[] }).diagnostics
  }
  return []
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

  async execute(name: AtlasToolName, raw: unknown, env: AtlasToolEnv): Promise<any> {
    try {
      if (name === 'atlas_guide') {
        const args = guideSchema.parse(raw)
        return readAuthoringGuides(args.topics)
      }
      const parsed = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
      const id =
        name === 'atlas_create'
          ? typeof parsed.operationId === 'string'
            ? 'map-' + (await hash({ operationId: parsed.operationId })).slice(0, 32)
            : ''
          : typeof parsed.mapId === 'string'
            ? parsed.mapId
            : ''
      return await serializeMap(`${workspaceComparisonKey(env.workspaceRoot)}\0${id}`, () =>
        this.invoke(name, raw, env),
      )
    } catch (e) {
      if (e instanceof AtlasToolError) throw e
      throw new AtlasToolError(
        errorCode(e),
        e instanceof Error ? e.message : String(e),
        extractDiagnostics(e),
      )
    }
  }

  private async invoke(name: AtlasToolName, raw: unknown, env: AtlasToolEnv): Promise<any> {
    const { port, drafts, signal } = env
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
      if (env.requestApproval) {
        const approved = await env.requestApproval(
          `清理未完成创建 ${args.mapId}，作废原请求 ${args.operationId}；不会删除完整地图。`,
          name,
        )
        if (!approved) throw new AtlasError('approval_required', '清理未获宿主授权')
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
    if ((name === 'atlas_create' || name === 'atlas_apply') && env.readOnly) {
      throw new AtlasError('permission_denied', '当前会话为只读')
    }

    const mapId =
      name === 'atlas_create'
        ? 'map-' + (await hash({ operationId: args.operationId })).slice(0, 32)
        : args.mapId

    const libraryState = (await env.readLibrary()).data
    if (libraryState.deletedMapIds?.includes(mapId) || libraryState.purgedMapIds?.includes(mapId)) {
      throw new AtlasError('map_deleted', '导图已在回收站')
    }
    if (name === 'atlas_create' && libraryState.retiredCreateIds?.includes(mapId)) {
      throw new AtlasError('create_discarded', '此创建请求已被清理并作废；如需重新创建，请使用新的operationId')
    }

    const txPort = env.transactionPort(mapId)
    const tx = new Transactions(txPort, this.owner)
    if (await txPort.read('.transactions/discarded-create.json')) {
      throw new AtlasError('create_discarded', '此创建请求已被清理并作废；如需重新创建，请使用新的operationId')
    }

    // ── atlas_read（严格只读）────────────────────────────────────────────
    if (name === 'atlas_read') {
      const snapshot = await readSnapshot(port, mapId)
      const selected = snapshot.map.nodes.filter(
        n =>
          (!args.nodeIds || args.nodeIds.includes(n.id)) &&
          (!args.viewIds ||
            snapshot.map.views.some(
              v =>
                args.viewIds.includes(v.id) &&
                (v.centerNodeId === n.id || v.occurrences.some(o => o.nodeId === n.id)),
            )) &&
          (!args.query ||
            [n.title, n.summary, snapshot.notes[n.id]]
              .join(' ')
              .toLowerCase()
              .includes(args.query.toLowerCase())),
      )
      const selector = await hash({ nodeIds: args.nodeIds, viewIds: args.viewIds, query: args.query })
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
        dsl: formatAtlasDsl(snapshot.map),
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

    // ── atlas_create ────────────────────────────────────────────────────
    if (name === 'atlas_create') {
      if (args.dsl !== undefined && args.dslFile !== undefined) {
        throw new AtlasError('invalid_data', '不能同时指定 dsl 与 dslFile')
      }
      if (args.dsl === undefined && args.dslFile === undefined) {
        throw new AtlasError('invalid_data', '创建导图必须提供 dsl 或 dslFile')
      }

      const readDsl = args.dslFile !== undefined ? await drafts.readDslFile(args.dslFile) : undefined
      const readNotes = args.notesDir !== undefined ? await drafts.readNotesDir(args.notesDir) : undefined
      const dslText = args.dsl ?? readDsl!.text
      const notes = readNotes?.notes ?? {}
      const request = await hash({ kind: 'create', dslText, notes })

      const replay = await tx.replay(args.operationId, request)
      if (replay !== undefined) return replay

      const reservationPath = `.transactions/${args.operationId}/reservation.json`
      const reservation = await txPort.read(reservationPath)
      if (reservation && reservation.text !== request) {
        throw new AtlasError('operation_conflict', '创建请求ID已用于其他内容')
      }
      const failed = await txPort.read(`.transactions/${args.operationId}/failed.json`)
      if (failed) {
        const record = JSON.parse(failed.text)
        if (!record || record.kind !== 'failed_create' || record.operationId !== args.operationId || record.request !== request) {
          throw new AtlasError('operation_conflict', '失败创建请求ID已用于其他内容或记录无效')
        }
      }

      // 传行内 dsl 时先自动落盘到 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建 notes/ 目录，
      // 这样即便后续解析/结构/图块校验失败，也会返回 draftFile 供 AI 局部修改后用 dslFile 重试。
      let savedDraft: SavedDslDraft | undefined
      if (args.dsl !== undefined) {
        savedDraft = await drafts.saveDslDraft(extractDslTopic(args.dsl, 'untitled'), args.dsl)
      }

      const finalDraftDir = savedDraft?.draftDir ?? readDsl!.draftDir
      const finalNotesDir = readNotes?.notesDir ?? savedDraft?.notesDir ?? `${finalDraftDir}/${DRAFT_NOTES_SUBDIR}`

      try {
        const parsed = parseAtlasDsl(dslText, { requireBoundSubgraphs: true })
        const map: any = { ...parsed.content, id: mapId, schemaVersion: 1 }
        assertNoteTargetNodes(Object.keys(notes), map)
        for (const n of map.nodes) {
          if (notes[n.id]) n.notePath = `notes/${n.id}.md`
        }
        const checked = validateMap(map, mapId)
        if (!checked.ok) throw new AtlasError('invalid_data', '创建结构无效', checked.diagnostics)

        const proposal = {
          map: checked.value,
          notes,
          affectedIds: checked.value.nodes.map(n => n.id),
          removals: [] as string[],
        }
        proposal.removals.push(...validateCandidatePlots({}, proposal.notes, proposal.map))

        const files = new Map<string, string | null>()
        files.set('map.json', text(proposal.map))
        for (const n of proposal.map.nodes) {
          if (n.notePath) files.set(n.notePath, proposal.notes[n.id] ?? '')
        }

        const overlay = overlayFiles(port, mapId, files)
        await readSnapshot(overlay, mapId)

        let reservationReady = false
        try {
          signal.throwIfAborted()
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
              placeholder.operationId !== args.operationId ||
              placeholder.request !== request
            ) {
              throw new AtlasError('unknown_directory', '不接管已有未知目录、已清理或非空创建目录')
            }
          }
          reservationReady = true
          if (!latestReservation) await txPort.put(reservationPath, request, null)

          const mutations = await fileMutations(txPort, files)
          const warningReport = collectToolWarnings(
            proposal.map,
            proposal.notes,
            buildCreateInspectionContext(proposal.map, args.notesDir !== undefined, Object.keys(notes).length),
          )
          const notedCount = proposal.map.nodes.filter(n => Boolean(n.notePath)).length
          const result = withWarningFields(
            {
              status: 'success',
              operationId: args.operationId,
              mapId,
              affectedIds: proposal.affectedIds,
              draftDir: finalDraftDir,
              notesDir: finalNotesDir,
              ...formatSaveReceipt('create', proposal.map.nodes.length, notedCount, notedCount, 0),
            },
            warningReport,
          )
          const verifyCreate = async () => {
            signal.throwIfAborted()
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
              args.operationId,
              request,
              mutations,
              result,
              verifyCreate,
              finalizeCreate,
            )
          }
          try {
            return await tx.commit(
              args.operationId,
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
              if (!(await env.releaseFailedCreate(mapId, args.operationId, request, errorCode(e)))) {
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
        if (savedDraft) {
          if (e instanceof AtlasToolError) throw e
          throw new AtlasToolError(errorCode(e), e instanceof Error ? e.message : String(e), extractDiagnostics(e), savedDraft)
        }
        throw e
      }
    }

    // ── atlas_preview / atlas_apply ─────────────────────────────────────
    const hasDsl = args.dsl !== undefined
    const hasDslFile = args.dslFile !== undefined
    const hasNotesDir = args.notesDir !== undefined
    const removeNoteIds: string[] = Array.isArray(args.removeNoteIds) ? [...new Set<string>(args.removeNoteIds)] : []
    const hasRemoveNotes = removeNoteIds.length > 0
    const hasInsertNote = args.insertNote !== undefined

    if (hasDsl && hasDslFile) {
      throw new AtlasError('invalid_data', '不能同时指定 dsl 与 dslFile')
    }
    if (hasInsertNote && (hasDsl || hasDslFile || hasNotesDir || hasRemoveNotes)) {
      throw new AtlasError('invalid_data', 'insertNote 不能与 dsl、dslFile、notesDir 或 removeNoteIds 同时使用')
    }
    if (!hasDsl && !hasDslFile && !hasNotesDir && !hasRemoveNotes && !hasInsertNote) {
      throw new AtlasError('invalid_data', '至少提供 dsl、dslFile、notesDir、removeNoteIds 或 insertNote 之一')
    }

    const readDsl = hasDslFile ? await drafts.readDslFile(args.dslFile) : undefined
    const readNotes = hasNotesDir ? await drafts.readNotesDir(args.notesDir) : undefined
    const dslText = hasDsl ? (args.dsl as string) : readDsl?.text
    const notesUpdates = readNotes?.notes

    const request = await hash({
      kind: 'apply',
      mapId,
      expectedFingerprint: args.expectedFingerprint,
      dslText: dslText ?? null,
      notes: notesUpdates ?? null,
      removeNoteIds,
      insertNote: args.insertNote ?? null,
    })

    if (name === 'atlas_apply') {
      const replay = await tx.replay(args.operationId, request)
      if (replay !== undefined) return replay
    }

    const snapshot = await readSnapshot(port, mapId)

    // 仅在非只读 atlas_apply 传行内 dsl 时自动落盘草稿；atlas_preview 严格只读不落盘。
    let savedDraft: SavedDslDraft | undefined
    if (name === 'atlas_apply' && hasDsl) {
      savedDraft = await drafts.saveDslDraft(extractDslTopic(args.dsl, snapshot.map.title), args.dsl)
    }

    const draftMeta: { draftDir?: string; notesDir?: string } = {}
    if (savedDraft) {
      draftMeta.draftDir = savedDraft.draftDir
      draftMeta.notesDir = readNotes?.notesDir ?? savedDraft.notesDir
    } else if (readDsl || readNotes) {
      const dir = readDsl?.draftDir ?? readNotes!.draftDir
      draftMeta.draftDir = dir
      draftMeta.notesDir = readNotes?.notesDir ?? `${dir}/${DRAFT_NOTES_SUBDIR}`
    }

    try {
      if (snapshot.fingerprint !== args.expectedFingerprint) {
        throw new AtlasError('version_conflict', '地图变化，请重新读取')
      }

      let computedChanges: Record<string, unknown>[] = []
      let proposal: {
        map: MapSnapshot['map']
        notes: Record<string, string>
        affectedIds: string[]
        removals: string[]
      }
      let newAnchoredPath: string | undefined

      if (hasInsertNote) {
        const change = args.insertNote
        const node = snapshot.map.nodes.find(item => item.id === change.nodeId)
        if (!node || change.anchor.mapId !== mapId || change.anchor.nodeId !== node.id) {
          throw new AtlasError('invalid_data', '正文位置引用与目标地图或节点不一致')
        }
        let markdown: string
        try {
          markdown = await insertAnchoredNote(snapshot.notes[node.id] ?? '', change.anchor, change.kind, change.markdown)
        } catch (error) {
          throw new AtlasError('invalid_data', (error as Error).message)
        }
        computedChanges = [{ op: 'set_note', nodeId: node.id, markdown }]
        proposal = candidate(snapshot, computedChanges)
        if (!node.notePath) {
          newAnchoredPath = proposal.map.nodes.find(item => item.id === node.id)?.notePath
          if (newAnchoredPath && (await txPort.read(newAnchoredPath))) {
            throw new AtlasError('version_conflict', '笔记目标已被占用，原文件已保留')
          }
        }
      } else if (dslText !== undefined) {
        const parsed = parseAtlasDsl(dslText)
        const existingViewIds = new Set(snapshot.map.views.map(v => v.id))
        const newlyAddedUnbound = parsed.content.views.filter(
          v => v.id !== parsed.content.rootViewId && !v.centerNodeId && !existingViewIds.has(v.id),
        )
        if (newlyAddedUnbound.length > 0) {
          const diagnostics: Diagnostic[] = newlyAddedUnbound.map(v => {
            const lineNo = parsed.viewLineNumbers?.[v.id] ?? 1
            return {
              path: `dsl:${lineNo}`,
              code: 'unbound_subgraph',
              message: `新增子图 ${v.id} 未绑定到任何父节点，侧栏将无法下钻；请在父视图节点后添加 \`-> sub:${v.id}\` 或在子图头注明 \`(of <nodeId>)\``,
            }
          })
          const list = newlyAddedUnbound
            .map(v => `${v.id}（第 ${parsed.viewLineNumbers?.[v.id] ?? '?'} 行）`)
            .join('、')
          throw new AtlasError(
            'invalid_data',
            `存在 ${newlyAddedUnbound.length} 个未绑定入口节点的新增子图，侧栏无法下钻：${list}。请在父视图对应节点后加 \`-> sub:<子图ID>\` 或在子图头注明 \`(of <nodeId>)\``,
            diagnostics,
          )
        }
        computedChanges = diffMapToChanges(snapshot.map, parsed.content, {
          currentNotes: snapshot.notes,
          ...(notesUpdates !== undefined ? { notesUpdates } : {}),
          ...(hasRemoveNotes ? { removeNoteIds } : {}),
        })
        proposal =
          computedChanges.length > 0
            ? candidate(snapshot, computedChanges)
            : {
                map: structuredClone(snapshot.map),
                notes: { ...snapshot.notes },
                affectedIds: [],
                removals: [],
              }
      } else {
        const removeSet = new Set(removeNoteIds)
        if (notesUpdates) {
          assertNoteTargetNodes(Object.keys(notesUpdates), snapshot.map)
          for (const [nodeId, markdown] of Object.entries(notesUpdates)) {
            if (removeSet.has(nodeId)) {
              throw new AtlasError('invalid_data', `节点 ${nodeId} 不能同时出现在 notesDir 与 removeNoteIds 中`)
            }
            if ((snapshot.notes[nodeId] ?? '') === markdown) continue
            computedChanges.push({ op: 'set_note', nodeId, markdown })
          }
        }
        for (const nodeId of removeSet) {
          const existingNode = snapshot.map.nodes.find(n => n.id === nodeId)
          if (!existingNode) {
            throw new AtlasError('invalid_data', `要清空正文的节点不存在：${nodeId}`)
          }
          if (!existingNode.notePath && !snapshot.notes[nodeId]) continue
          computedChanges.push({ op: 'remove_note', nodeId })
        }
        proposal =
          computedChanges.length > 0
            ? candidate(snapshot, computedChanges)
            : {
                map: structuredClone(snapshot.map),
                notes: { ...snapshot.notes },
                affectedIds: [],
                removals: [],
              }
      }

      // 默认静默规划旧格式升级（v1/columns 布局、旧 dsh-plot、旧图片引用），损坏旧图块原样保留。
      const legacyPlan = planLegacyMapMigration(snapshot, isValidNormalizedPlot)
      for (const [nodeId, migratedMarkdown] of Object.entries(legacyPlan.notes)) {
        if (!proposal.map.nodes.some(n => n.id === nodeId)) continue
        if ((proposal.notes[nodeId] ?? '') === (snapshot.notes[nodeId] ?? '') && !removeNoteIds.includes(nodeId)) {
          proposal.notes[nodeId] = migratedMarkdown
          if (!proposal.affectedIds.includes(nodeId)) proposal.affectedIds.push(nodeId)
        }
      }

      if (computedChanges.length === 0 && !legacyPlan.needsMigration) {
        if (name === 'atlas_preview') {
          this.prunePreviews()
          const token = randomUUID()
          this.previews.set(token, {
            workspace: env.workspaceRoot,
            mapId,
            fingerprint: snapshot.fingerprint,
            request: await hash(computedChanges),
            removals: [],
            approved: false,
            createdAt: Date.now(),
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
          operationId: args.operationId,
          mapId,
          affectedIds: [],
          fingerprint: snapshot.fingerprint,
          noChange: true,
          ...draftMeta,
          summary: '内容与当前导图一致，无需变更',
        }
      }

      proposal.removals.push(...validateCandidatePlots(snapshot.notes, proposal.notes, proposal.map))

      const files = new Map<string, string | null>()
      if (JSON.stringify(snapshot.map) !== JSON.stringify(proposal.map)) {
        files.set('map.json', text(proposal.map))
      }
      for (const n of proposal.map.nodes) {
        if (n.notePath) files.set(n.notePath, proposal.notes[n.id] ?? '')
      }
      for (const n of snapshot.map.nodes) {
        if (
          n.notePath &&
          !proposal.map.nodes.some(next => next.notePath && normalizeNotePathKey(next.notePath) === normalizeNotePathKey(n.notePath!))
        ) {
          files.set(n.notePath, null)
        }
      }

      const membership = (map: MapSnapshot['map']) =>
        map.views.map(v => ({ id: v.id, groups: v.groups.map(g => g.id), occurrences: v.occurrences }))
      const baseLayout = legacyPlan.layout ?? snapshot.layout
      const membershipChanged = JSON.stringify(membership(snapshot.map)) !== JSON.stringify(membership(proposal.map))
      if (baseLayout && membershipChanged) {
        files.set('layout.json', text(fillLayout(proposal.map, baseLayout, {})))
      } else if (legacyPlan.layout) {
        files.set('layout.json', text(legacyPlan.layout))
      }

      const overlay = overlayFiles(port, mapId, files)
      await readSnapshot(overlay, mapId)

      // previewToken 绑定编译后的规范化变更集合哈希，使 dsl -> preview_required(draftFile) -> atlas_preview(dslFile) -> atlas_apply(dslFile) 100% 匹配。
      const previewRequestHash = await hash(computedChanges)

      const inspectionMode = hasInsertNote ? 'insert_note' : dslText !== undefined ? 'structural' : 'notes_only'
      const warningReport = collectToolWarnings(
        proposal.map,
        proposal.notes,
        buildInspectionContext({
          mode: inspectionMode,
          beforeMap: snapshot.map,
          beforeNotes: snapshot.notes,
          afterMap: proposal.map,
          computedChanges,
          hasNotesDir,
          hasRemoveNotes,
          notesUpdateCount: notesUpdates ? Object.keys(notesUpdates).length : 0,
          ...(hasInsertNote ? { insertNodeId: args.insertNote.nodeId } : {}),
        }),
      )

      if (name === 'atlas_preview') {
        this.prunePreviews()
        const token = randomUUID()
        this.previews.set(token, {
          workspace: env.workspaceRoot,
          mapId,
          fingerprint: snapshot.fingerprint,
          request: previewRequestHash,
          removals: proposal.removals,
          approved: false,
          createdAt: Date.now(),
        })
        return withWarningFields(
          {
            status: 'preview',
            previewToken: token,
            affectedIds: proposal.affectedIds,
            removals: proposal.removals,
            summary: '候选已校验，尚未保存',
          },
          warningReport,
        )
      }

      if (proposal.removals.length) {
        const preview = this.previews.get(args.previewToken)
        if (
          !preview ||
          Date.now() - preview.createdAt > PREVIEW_TTL_MS ||
          !sameWorkspaceKey(preview.workspace, env.workspaceRoot) ||
          preview.mapId !== mapId ||
          preview.fingerprint !== snapshot.fingerprint ||
          preview.request !== previewRequestHash
        ) {
          throw new AtlasError('preview_required', '删除须先预览当前版本影响')
        }
        if (!preview.approved && env.requestApproval) {
          const approved = await env.requestApproval('删除影响：' + proposal.removals.join('、'), name)
          if (!approved) throw new AtlasError('approval_required', '删除未获宿主授权')
          preview.approved = true
        }
      }

      const mutations = await fileMutations(txPort, files)
      if (newAnchoredPath && !mutations.some(item => item.path === newAnchoredPath && item.before === null)) {
        throw new AtlasError('version_conflict', '笔记目标已被占用，原文件已保留')
      }

      const totalNoted = proposal.map.nodes.filter(n => Boolean(n.notePath)).length
      const writtenNotes = computedChanges.filter(c => c.op === 'set_note').length
      const removedNotes = computedChanges.filter(c => c.op === 'remove_note').length
      const result = withWarningFields(
        {
          status: 'success',
          operationId: args.operationId,
          mapId,
          affectedIds: proposal.affectedIds,
          ...draftMeta,
          ...formatSaveReceipt('apply', proposal.map.nodes.length, totalNoted, writtenNotes, removedNotes),
        },
        warningReport,
      )

      const verifyApply = async () => {
        signal.throwIfAborted()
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
            args.operationId,
            request,
            mutations,
            result,
            verifyApply,
            finalizeApply,
          )
        : await (async () => {
            try {
              return await tx.commit(
                args.operationId,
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
      if (savedDraft) {
        if (e instanceof AtlasToolError) throw e
        throw new AtlasToolError(errorCode(e), e instanceof Error ? e.message : String(e), extractDiagnostics(e), savedDraft)
      }
      throw e
    }
  }
}
