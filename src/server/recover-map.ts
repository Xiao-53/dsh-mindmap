import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { MapSnapshot, RecoverMapResult } from '../shared/map-types.ts'
import { idSchema } from '../shared/validate-map.ts'
import { createHostFiles, mapPath, readSnapshot, type MapFilePort } from './map-files.ts'
import { transactionPort } from './tools/storage.ts'
import { CommitError, Transactions } from './transaction.ts'

export const recoverMapSchema = z.strictObject({
  op: z.literal('recoverMap'),
  mapId: idSchema,
  expectedWorkspaceKey: z.string().min(1),
  mode: z.enum(['safe', 'force_unlock']).optional(),
  omitResources: z.boolean().optional(),
})
export type RecoverMapRequest = z.infer<typeof recoverMapSchema>

const ACTIVE_LOCK = '.transactions/active.json'

async function tryReadRecoveredSnapshot(
  port: MapFilePort,
  mapId: string,
  omitResources: boolean,
): Promise<{ snapshot?: MapSnapshot; purgePending: boolean }> {
  const purgePending = !(await port.absent(mapPath(mapId, '.transactions/purge.json')))
  if (purgePending) return { snapshot: undefined, purgePending: true }
  try {
    const snapshot = await readSnapshot(port, mapId, true, { omitResources })
    return { snapshot, purgePending: false }
  } catch {
    return { snapshot: undefined, purgePending: false }
  }
}

export async function recoverMap(
  ctx: Context,
  scope: WorkspaceFileScope,
  req: RecoverMapRequest,
  policy: SandboxExecutionPolicy,
  signal: AbortSignal,
): Promise<RecoverMapResult> {
  signal.throwIfAborted()
  const mode = req.mode ?? 'safe'
  const omitResources = req.omitResources ?? true
  const port = createHostFiles(ctx, scope, signal, policy)
  const txPort = transactionPort(ctx, scope, req.mapId, policy)

  const lock = await txPort.read(ACTIVE_LOCK)
  if (!lock) {
    const { snapshot, purgePending } = await tryReadRecoveredSnapshot(port, req.mapId, omitResources)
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
    // 受控兜底解锁：严格只按版本移除 .transactions/active.json，严禁删改任何正式内容文件。
    await txPort.remove(ACTIVE_LOCK, lock.version)
    const { snapshot, purgePending } = await tryReadRecoveredSnapshot(port, req.mapId, omitResources)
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

  // 在同图 serializeMap 串行队列内，残留的 purge / create-cleanup 锁说明前序操作已终止，可安全移除。
  if (
    parsed &&
    typeof parsed === 'object' &&
    'kind' in parsed &&
    ((parsed as { kind?: unknown }).kind === 'purge' || (parsed as { kind?: unknown }).kind === 'create-cleanup')
  ) {
    const current = await txPort.read(ACTIVE_LOCK)
    if (current && current.text === lock.text) {
      await txPort.remove(ACTIVE_LOCK, current.version)
    }
    const { snapshot, purgePending } = await tryReadRecoveredSnapshot(port, req.mapId, omitResources)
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
    const { snapshot, purgePending } = await tryReadRecoveredSnapshot(port, req.mapId, omitResources)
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
      e instanceof CommitError && e.affectedPaths?.length
        ? e.affectedPaths
        : [ACTIVE_LOCK]
    return {
      outcome: 'manual_unlock_required',
      message: `无法自动无损恢复（${e instanceof Error ? e.message : String(e)}）；您可以确认解除异常锁定并保留当前磁盘内容。`,
      affectedPaths,
      canForceUnlock: true,
    }
  }
}
