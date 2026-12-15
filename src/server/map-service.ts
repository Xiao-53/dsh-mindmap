import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { librarySchema } from '../shared/library.ts'
import { idSchema } from '../shared/validate-map.ts'
import { sameWorkspaceKey, workspaceComparisonKey } from '../shared/workspace-path.ts'
import { serializeMap } from './map-queue.ts'
import {
  commitEditSchema,
  createDshMapRepository,
  editStatusSchema,
  migrateLegacySchema,
  recoverMapSchema,
} from './map-repository.ts'
import { AtlasError, errorCode } from './workspace-fs.ts'

const requestSchema = z.discriminatedUnion('op', [
  commitEditSchema,
  editStatusSchema,
  migrateLegacySchema,
  recoverMapSchema,
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({
    op: z.literal('cleanupCreate'),
    mapId: idSchema,
    operationId: idSchema,
    expectedWorkspaceKey: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('cleanupOrphanAssets'),
    mapId: idSchema,
    expectedFingerprint: z.string().min(1),
    expectedWorkspaceKey: z.string().min(1),
    assetIds: z.array(idSchema).optional(),
  }),
  z.strictObject({
    op: z.literal('compactRetired'),
    expectedWorkspaceKey: z.string().min(1),
    keepRecent: z.number().int().min(0).optional(),
  }),
  z.strictObject({
    op: z.literal('purge'),
    mapIds: z.array(idSchema).min(1),
    version: z.string().nullable(),
    expectedWorkspaceKey: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('rename'),
    mapId: idSchema,
    title: z.string().trim().min(1).max(120),
    previousTitle: z.string(),
    expectedWorkspaceKey: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('create'),
    title: z.string().trim().min(1).max(120),
    expectedWorkspaceKey: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('saveLibrary'),
    data: librarySchema,
    version: z.string().nullable(),
    expectedWorkspaceKey: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('read'),
    mapId: idSchema,
    expectedWorkspaceKey: z.string().min(1).optional(),
    omitResources: z.boolean().optional(),
    ifNoneMatch: z.string().min(1).optional(),
  }),
  z.strictObject({
    op: z.literal('readResources'),
    mapId: idSchema,
    nodeIds: z.array(idSchema).min(1).max(64).optional(),
    expectedWorkspaceKey: z.string().min(1).optional(),
  }),
])

const WRITE_OPS = new Set([
  'commitEdit',
  'migrateLegacy',
  'recoverMap',
  'cleanupCreate',
  'cleanupOrphanAssets',
  'compactRetired',
  'purge',
  'rename',
  'create',
  'saveLibrary',
])

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshAtlas: MapService
  }
}

/**
 * Thin Typert RPC adapter delegating all map/library storage, locking,
 * recovery, maintenance, and cache invalidation to `MapRepository`.
 */
export class MapService extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'dshAtlas')
  }

  @Remote
  async request(
    workspaceFileScope: WorkspaceFileScope,
    payload: string,
    signal: AbortSignal,
  ): Promise<string> {
    let operationId: string | undefined
    try {
      if (new TextEncoder().encode(payload).length > 24 * 1024 * 1024) {
        throw new AtlasError('resource_too_large', '请求超过 24 MiB')
      }
      const req = requestSchema.parse(JSON.parse(payload))
      operationId = 'operationId' in req ? req.operationId : undefined
      if (
        req.op !== 'list' &&
        req.expectedWorkspaceKey !== undefined &&
        !sameWorkspaceKey(req.expectedWorkspaceKey, workspaceFileScope.workspaceRoot)
      ) {
        throw new AtlasError(
          'workspace_changed',
          '会话工作目录已变更，请刷新切换至当前工作目录',
        )
      }

      const wsKey = workspaceComparisonKey(workspaceFileScope.workspaceRoot)
      const queueKey =
        req.op === 'saveLibrary' || req.op === 'create' || req.op === 'compactRetired'
          ? `${wsKey}\0__library__`
          : req.op === 'purge'
            ? `${wsKey}\0__purge__`
            : `${wsKey}\0${'mapId' in req ? req.mapId : ''}`

      const resolveWritePolicy = () => {
        const session = this.ctx.sessions.get(workspaceFileScope.sessionId)
        if (!session) {
          throw new AtlasError('session_unavailable', '来源会话未加载，无法保存')
        }
        const policy = this.ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only') {
          throw new AtlasError(
            'permission_denied',
            '当前会话为只读，布局保留在内存；切换到允许工作区写入的会话后可重试',
          )
        }
        if (!sameWorkspaceKey(policy.workspaceRoot, workspaceFileScope.workspaceRoot)) {
          throw new AtlasError('workspace_changed', '会话工作目录已变更，请刷新切换至当前工作目录')
        }
        return policy
      }

      const run = async () => {
        signal.throwIfAborted()
        const policy = WRITE_OPS.has(req.op) ? resolveWritePolicy() : undefined
        const repo = createDshMapRepository(this.ctx, workspaceFileScope, signal, policy)

        if (req.op === 'list') return repo.listLibraryAndMaps()
        if (req.op === 'create') return repo.createMap(req.title)
        if (req.op === 'saveLibrary') return repo.saveLibrary(req.data, req.version)
        if (req.op === 'cleanupCreate') return repo.cleanupCreate(req.mapId, req.operationId)
        if (req.op === 'compactRetired') return repo.compactRetired(req.keepRecent)
        if (req.op === 'purge') {
          return repo.purgeMaps(req.mapIds, req.version, () => {
            resolveWritePolicy()
          })
        }
        if (req.op === 'recoverMap') {
          const currentLibrary = (await repo.readLibrary()).data
          if (currentLibrary.purgedMapIds?.includes(req.mapId)) {
            throw new AtlasError('map_deleted', '此导图已彻底删除，无法恢复')
          }
          return repo.recoverMap(req)
        }

        const currentLibrary = (await repo.readLibrary()).data
        if (
          currentLibrary.deletedMapIds?.includes(req.mapId) ||
          currentLibrary.purgedMapIds?.includes(req.mapId)
        ) {
          throw new AtlasError('map_deleted', '此导图已在回收站，请先恢复')
        }

        if (req.op === 'cleanupOrphanAssets') {
          return repo.cleanupOrphanAssets(req.mapId, req.expectedFingerprint, req.assetIds)
        }
        if (req.op === 'editStatus') return repo.editStatus(req)
        if (req.op === 'commitEdit') return repo.commitEdit(req)
        if (req.op === 'migrateLegacy') return repo.migrateLegacyMap(req)
        if (req.op === 'rename') {
          await repo.renameMap(req.mapId, req.title, req.previousTitle)
          return null
        }
        if (req.op === 'readResources') return repo.readNodeResources(req.mapId, req.nodeIds)
        return repo.readMapWithConditional(req.mapId, {
          omitResources: req.omitResources,
          ifNoneMatch: req.ifNoneMatch,
        })
      }

      return JSON.stringify({
        ok: true,
        value: await (req.op === 'list' ? run() : serializeMap(queueKey, run)),
      })
    } catch (e) {
      signal.throwIfAborted()
      const code = errorCode(e)
      return JSON.stringify({
        ok: false,
        operationId,
        commitState:
          code === 'failed_rolled_back'
            ? 'rolled_back'
            : [
                  'verification_required',
                  'permission_denied',
                  'invalid_data',
                  'resource_too_large',
                  'workspace_changed',
                  'session_unavailable',
                ].includes(code)
              ? 'not_applied'
              : 'unknown',
        code,
        message: e instanceof Error ? e.message : String(e),
        diagnostics:
          typeof e === 'object' && e !== null && 'diagnostics' in e
            ? (e as { diagnostics: unknown }).diagnostics
            : [],
      })
    }
  }
}
