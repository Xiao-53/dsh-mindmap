import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { insertAnchoredNote } from '../../shared/note-position.ts'
import { digest } from '../../shared/fingerprint.ts'
import { fillLayout } from '../../shared/layout.ts'
import { planLegacyMapMigration } from '../../shared/legacy-migrate.ts'
import { isValidNormalizedPlot } from '../../shared/note-plot.ts'
import type { LibraryState } from '../../shared/library.ts'
import type { Diagnostic, MapSnapshot } from '../../shared/map-types.ts'
import { validateMap } from '../../shared/validate-map.ts'
import { workspaceComparisonKey, sameWorkspaceKey, normalizeNotePathKey } from '../../shared/workspace-path.ts'
import { overlayFiles, fileMutations } from '../edit-service.ts'
import { AtlasError, errorCode, inspectCreatePlaceholder, listMaps, mapPath, readSnapshot, type MapFilePort } from '../map-files.ts'
import { serializeMap } from '../map-queue.ts'
import { Transactions, type TransactionPort } from '../transaction.ts'
import { candidate, validateCandidatePlots } from './candidate.ts'
import { applySchema, cleanupCreateSchema, createSchema, previewSchema, readSchema } from './schemas.ts'

export class AtlasToolError extends Error {
  status: string
  code: string
  diagnostics: Diagnostic[]
  constructor(status: string, message: string, diagnostics: Diagnostic[] = []) {
    super(JSON.stringify({ status, message, diagnostics }))
    this.name = 'AtlasToolError'
    this.status = status
    this.code = status
    this.diagnostics = diagnostics
  }
}

export type AtlasToolName =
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

export const listSchema = z.strictObject({})

export const ATLAS_TOOLS: readonly AtlasToolDef[] = [
  {
    name: 'atlas_list',
    schema: listSchema,
    description: '列出当前工作区有效思维导图。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_read',
    schema: readSchema,
    description: '读取完整结构及分页笔记、稳定ID和版本；沿nextCursor读取剩余笔记。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_create',
    schema: createSchema,
    description: '创建通用思维导图：架构设计、知识整理等。只提供内容和Markdown，不提供路径、布局或界面代码。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_preview',
    schema: previewSchema,
    description: '预览有序变更及删除影响，不保存。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_apply',
    schema: applySchema,
    description: '条件提交最小变更；正文位置引用使用单项 insert_note_content。删除须当前版本预览（宿主模式另需授权）。相同请求重试复用operationId。',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_cleanup_create',
    schema: cleanupCreateSchema,
    description: '用户要求清理时，清理atlas_list.incompleteCreates中的指定记录并作废原创建请求。拒绝完整地图、未知内容与活动事务，不接受任意路径。',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
] as const

export interface AtlasToolEnv {
  workspaceRoot: string
  readOnly: boolean
  signal: AbortSignal
  port: MapFilePort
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

export interface AtlasToolExecuteOptions {
  migrateLegacy?: boolean
}

export class AtlasToolEngine {
  private readonly owner = randomUUID()
  private readonly previews = new Map<string, PreviewEntry>()

  private prunePreviews() {
    const now = Date.now()
    for (const [k, v] of this.previews) if (now - v.createdAt > PREVIEW_TTL_MS) this.previews.delete(k)
    while (this.previews.size >= MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value!)
  }

  async execute(name: AtlasToolName, raw: unknown, env: AtlasToolEnv, options?: AtlasToolExecuteOptions): Promise<any> {
    try {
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
        this.invoke(name, raw, env, options),
      )
    } catch (e) {
      throw new AtlasToolError(
        errorCode(e),
        e instanceof Error ? e.message : String(e),
        e instanceof AtlasError ? e.diagnostics : [],
      )
    }
  }

  private async invoke(name: AtlasToolName, raw: unknown, env: AtlasToolEnv, options?: AtlasToolExecuteOptions): Promise<any> {
    const { port, signal } = env
    if (name === 'atlas_list') {
      listSchema.parse(raw)
      const library = (await env.readLibrary()).data
      const retired = new Set([...(library.purgedMapIds ?? []), ...(library.retiredCreateIds ?? [])])
      const listing = await listMaps(port, retired)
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

    const migrateOnly = Boolean(
      options?.migrateLegacy &&
      (name === 'atlas_apply' || name === 'atlas_preview') &&
      raw &&
      typeof raw === 'object' &&
      Array.isArray((raw as { changes?: unknown }).changes) &&
      (raw as { changes: unknown[] }).changes.length === 0,
    )
    const args: any = migrateOnly
      ? (name === 'atlas_preview'
          ? previewSchema.omit({ changes: true }).extend({ changes: z.array(z.never()).length(0) })
          : applySchema.omit({ changes: true }).extend({ changes: z.array(z.never()).length(0) })
        ).parse(raw)
      : (
          name === 'atlas_read'
            ? readSchema
            : name === 'atlas_create'
              ? createSchema
              : name === 'atlas_preview'
                ? previewSchema
                : applySchema
        ).parse(raw)
    const request = await hash(options?.migrateLegacy ? { ...args, migrateLegacy: true } : args)
    const mapId = name === 'atlas_create' ? 'map-' + (await hash({ operationId: args.operationId })).slice(0, 32) : args.mapId
    const libraryState = (await env.readLibrary()).data
    if (libraryState.deletedMapIds?.includes(mapId) || libraryState.purgedMapIds?.includes(mapId))
      throw new AtlasError('map_deleted', '导图已在回收站')
    if (name === 'atlas_create' && libraryState.retiredCreateIds?.includes(mapId))
      throw new AtlasError('create_discarded', '此创建请求已被清理并作废；如需重新创建，请使用新的operationId')

    const txPort = env.transactionPort(mapId)
    const tx = new Transactions(txPort, this.owner)
    if (await txPort.read('.transactions/discarded-create.json'))
      throw new AtlasError('create_discarded', '此创建请求已被清理并作废；如需重新创建，请使用新的operationId')
    if (name === 'atlas_create' || name === 'atlas_apply') {
      const replay = await tx.replay(args.operationId, request)
      if (replay !== undefined) return replay
    }
    if (name === 'atlas_create') {
      if (env.readOnly) throw new AtlasError('permission_denied', '当前会话为只读')
      const reservationPath = `.transactions/${args.operationId}/reservation.json`
      const reservation = await txPort.read(reservationPath)
      if (reservation && reservation.text !== request)
        throw new AtlasError('operation_conflict', '创建请求ID已用于其他内容')
      const failed = await txPort.read(`.transactions/${args.operationId}/failed.json`)
      if (failed) {
        const record = JSON.parse(failed.text)
        if (!record || record.kind !== 'failed_create' || record.operationId !== args.operationId || record.request !== request)
          throw new AtlasError('operation_conflict', '失败创建请求ID已用于其他内容或记录无效')
      }
    }

    let snapshot: MapSnapshot | undefined
    if (name !== 'atlas_create') snapshot = await readSnapshot(port, mapId)
    if (name === 'atlas_read') {
      // 每页含相同的完整结构，笔记分页；过滤仍返回结构依赖，禁止静默省略。
      const selected = snapshot!.map.nodes.filter(
        n =>
          (!args.nodeIds || args.nodeIds.includes(n.id)) &&
          (!args.viewIds ||
            snapshot!.map.views.some(
              v =>
                args.viewIds.includes(v.id) &&
                (v.centerNodeId === n.id || v.occurrences.some(o => o.nodeId === n.id)),
            )) &&
          (!args.query ||
            [n.title, n.summary, snapshot!.notes[n.id]]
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
          cursor.version !== snapshot!.fingerprint ||
          cursor.selector !== selector ||
          cursor.mapId !== mapId ||
          !sameWorkspaceKey(cursor.workspace, env.workspaceRoot)
        )
          throw new AtlasError('cursor_expired', '地图或筛选变化，请重新读取')
        offset = cursor.offset
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > selected.length)
          throw new AtlasError('invalid_cursor', '分页位置无效')
      }
      const page = selected.slice(offset, offset + 10)
      return {
        status: 'success',
        map: snapshot!.map,
        notes: Object.fromEntries(page.map(n => [n.id, snapshot!.notes[n.id]])),
        fingerprint: snapshot!.fingerprint,
        notesTotal: selected.length,
        nextCursor:
          offset + 10 < selected.length
            ? Buffer.from(
                JSON.stringify({
                  version: snapshot!.fingerprint,
                  selector,
                  mapId,
                  workspace: env.workspaceRoot,
                  offset: offset + 10,
                }),
              ).toString('base64url')
            : null,
      }
    }

    if (snapshot && snapshot.fingerprint !== args.expectedFingerprint)
      throw new AtlasError('version_conflict', '地图变化，请重新读取')

    let proposal
    let newAnchoredPath: string | undefined
    let legacyPlan: ReturnType<typeof planLegacyMapMigration> | undefined
    if (name === 'atlas_create') {
      const map = { ...args.content, id: mapId, schemaVersion: 1 }
      for (const nodeId of Object.keys(args.notes))
        if (!map.nodes.some((n: any) => n.id === nodeId))
          throw new AtlasError('invalid_data', `笔记节点不存在：${nodeId}`)
      for (const n of map.nodes) if (args.notes[n.id]) n.notePath = `notes/${n.id}.md`
      const checked = validateMap(map, mapId)
      if (!checked.ok) throw new AtlasError('invalid_data', '创建结构无效', checked.diagnostics)
      proposal = { map: checked.value, notes: args.notes, affectedIds: map.nodes.map((n: any) => n.id), removals: [] as string[] }
    } else if (migrateOnly) {
      proposal = {
        map: structuredClone(snapshot!.map),
        notes: { ...snapshot!.notes },
        affectedIds: [] as string[],
        removals: [] as string[],
      }
    } else {
      const change = args.changes[0]
      if (change.op === 'insert_note_content') {
        const node = snapshot!.map.nodes.find(item => item.id === change.nodeId)
        if (!node || change.anchor.mapId !== mapId || change.anchor.nodeId !== node.id)
          throw new AtlasError('invalid_data', '正文位置引用与目标地图或节点不一致')
        let markdown: string
        try {
          markdown = await insertAnchoredNote(snapshot!.notes[node.id] ?? '', change.anchor, change.kind, change.markdown)
        } catch (error) {
          throw new AtlasError('invalid_data', (error as Error).message)
        }
        proposal = candidate(snapshot!, [{ op: 'set_note', nodeId: node.id, markdown }])
        if (!node.notePath) {
          newAnchoredPath = proposal.map.nodes.find(item => item.id === node.id)?.notePath
          if (newAnchoredPath && (await txPort.read(newAnchoredPath)))
            throw new AtlasError('version_conflict', '笔记目标已被占用，原文件已保留')
        }
      } else {
        proposal = candidate(snapshot!, args.changes)
      }
    }

    if (snapshot && options?.migrateLegacy) {
      legacyPlan = planLegacyMapMigration(snapshot, isValidNormalizedPlot)
      for (const [nodeId, migratedMarkdown] of Object.entries(legacyPlan.notes)) {
        if (!proposal.map.nodes.some(n => n.id === nodeId)) continue
        // 仅对本次未显式改写的旧节点应用自动迁移，避免覆盖新写入内容。
        if ((proposal.notes[nodeId] ?? '') === (snapshot.notes[nodeId] ?? '')) {
          proposal.notes[nodeId] = migratedMarkdown
          if (!proposal.affectedIds.includes(nodeId)) proposal.affectedIds.push(nodeId)
        }
      }
    }

    proposal.removals.push(...validateCandidatePlots(snapshot?.notes ?? {}, proposal.notes, proposal.map))
    const files = new Map<string, string | null>()
    if (!snapshot || JSON.stringify(snapshot.map) !== JSON.stringify(proposal.map)) files.set('map.json', text(proposal.map))
    for (const n of proposal.map.nodes) if (n.notePath) files.set(n.notePath, proposal.notes[n.id] ?? '')
    for (const n of snapshot?.map.nodes ?? [])
      if (
        n.notePath &&
        !proposal.map.nodes.some(next => next.notePath && normalizeNotePathKey(next.notePath) === normalizeNotePathKey(n.notePath!))
      )
        files.set(n.notePath, null)
    const membership = (map: MapSnapshot['map']) =>
      map.views.map(v => ({ id: v.id, groups: v.groups.map(g => g.id), occurrences: v.occurrences }))
    const baseLayout = legacyPlan?.layout ?? snapshot?.layout
    const membershipChanged = Boolean(
      snapshot && JSON.stringify(membership(snapshot.map)) !== JSON.stringify(membership(proposal.map)),
    )
    if (baseLayout && membershipChanged) {
      files.set('layout.json', text(fillLayout(proposal.map, baseLayout, {})))
    } else if (legacyPlan?.layout) {
      files.set('layout.json', text(legacyPlan.layout))
    }

    const overlay = overlayFiles(port, mapId, files)
    // 候选包含笔记资源解析与布局校验，正式写入前完成。
    await readSnapshot(overlay, mapId)

    if (name === 'atlas_preview') {
      this.prunePreviews()
      const token = randomUUID()
      this.previews.set(token, {
        workspace: env.workspaceRoot,
        mapId,
        fingerprint: snapshot!.fingerprint,
        request: await hash(args.changes),
        removals: proposal.removals,
        approved: false,
        createdAt: Date.now(),
      })
      return { status: 'preview', previewToken: token, affectedIds: proposal.affectedIds, removals: proposal.removals, summary: '候选已校验，尚未保存' }
    }
    if (env.readOnly) throw new AtlasError('permission_denied', '当前会话为只读')
    if (proposal.removals.length) {
      const preview = this.previews.get(args.previewToken)
      if (
        !preview ||
        Date.now() - preview.createdAt > PREVIEW_TTL_MS ||
        !sameWorkspaceKey(preview.workspace, env.workspaceRoot) ||
        preview.mapId !== mapId ||
        preview.fingerprint !== snapshot!.fingerprint ||
        preview.request !== (await hash(args.changes))
      )
        throw new AtlasError('preview_required', '删除须先预览当前版本影响')
      if (!preview.approved && env.requestApproval) {
        const approved = await env.requestApproval('删除影响：' + proposal.removals.join('、'), name)
        if (!approved) throw new AtlasError('approval_required', '删除未获宿主授权')
        preview.approved = true
      }
    }

    // 完整候选（含正文资源）校验通过后才占目录；无效参数不产生新目录。
    let reservationReady = false
    try {
      if (name === 'atlas_create') {
        signal.throwIfAborted()
        if (await txPort.read('.transactions/discarded-create.json'))
          throw new AtlasError('create_discarded', '创建请求已被清理并作废，停止占位')
        const path = `.transactions/${args.operationId}/reservation.json`
        const reservation = await txPort.read(path)
        if (reservation && reservation.text !== request)
          throw new AtlasError('operation_conflict', '创建请求ID已用于其他内容')
        if ((await port.list()).includes(mapId)) {
          const placeholder = await inspectCreatePlaceholder(port, mapId)
          if (
            !placeholder ||
            placeholder.state === 'discarded' ||
            placeholder.state === 'cleanup_pending' ||
            placeholder.operationId !== args.operationId ||
            placeholder.request !== request
          )
            throw new AtlasError('unknown_directory', '不接管已有未知目录、已清理或非空创建目录')
        }
        reservationReady = true
        if (!reservation) await txPort.put(path, request, null)
      }
      const mutations = await fileMutations(txPort, files)
      if (newAnchoredPath && !mutations.some(item => item.path === newAnchoredPath && item.before === null))
        throw new AtlasError('version_conflict', '笔记目标已被占用，原文件已保留')
      const result = {
        status: 'success',
        operationId: args.operationId,
        mapId,
        affectedIds: proposal.affectedIds,
        summary: name === 'atlas_create' ? '思维导图已创建' : '变更已保存',
      }
      const saved = await tx.commit(
        args.operationId,
        request,
        mutations,
        result,
        async () => {
          signal.throwIfAborted()
          if (await txPort.read('.transactions/discarded-create.json'))
            throw new AtlasError('create_discarded', '创建请求已被清理并作废，停止提交')
          if (snapshot) {
            const live = await readSnapshot(
              { ...port, absent: async path => (path === mapPath(mapId, '.transactions/active.json') ? true : port.absent(path)) },
              mapId,
            )
            if (live.fingerprint !== snapshot.fingerprint) throw new AtlasError('version_conflict', '提交前版本变化')
          } else if (!(await port.absent(mapPath(mapId, 'map.json')))) {
            throw new AtlasError('version_conflict', '创建目标已存在')
          }
        },
        async () => ({
          ...result,
          fingerprint: (
            await readSnapshot(
              { ...port, absent: async path => (path === mapPath(mapId, '.transactions/active.json') ? true : port.absent(path)) },
              mapId,
            )
          ).fingerprint,
        }),
      )
      if (name === 'atlas_apply' && args.previewToken) this.previews.delete(args.previewToken)
      return saved
    } catch (e) {
      if (reservationReady && errorCode(e) !== 'recovery_required') {
        try {
          if (!(await env.releaseFailedCreate(mapId, args.operationId, request, errorCode(e)))) {
            throw new Error('发现未知内容或活动状态，保留创建资料')
          }
        } catch (cleanup) {
          throw new AtlasError(errorCode(e), String(e), [
            ...(e instanceof AtlasError ? e.diagnostics : []),
            { path: mapPath(mapId, '.'), code: 'cleanup_incomplete', message: `创建清理未完成，原资料保留：${String(cleanup)}` },
          ])
        }
      }
      throw e
    }
  }
}
