import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { sameWorkspaceKey } from '../shared/workspace-path.ts'
import { cleanupCreateWithPorts, createDshMapRepository } from './map-repository.ts'
import { AtlasError } from './workspace-fs.ts'

export { cleanupCreateWithPorts }

// UI 与 DSH 共用；调用方必须已取得用户的清理意图，并持有本图的会话队列。
export async function cleanupCreate(
  ctx: Context,
  scope: WorkspaceFileScope,
  mapId: string,
  operationId: string,
  policy: SandboxExecutionPolicy,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (policy.mode === 'read-only') {
    throw new AtlasError('permission_denied', '只读会话不能清理创建记录')
  }
  if (!sameWorkspaceKey(policy.workspaceRoot, scope.workspaceRoot)) {
    throw new AtlasError('workspace_changed', '清理工作区已变化')
  }
  return createDshMapRepository(ctx, scope, signal, policy).cleanupCreate(mapId, operationId)
}
