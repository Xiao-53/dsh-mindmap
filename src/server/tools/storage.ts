import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { createAtlasStorage } from '../atlas-storage.ts'
import { createDshWorkspaceFs } from '../dsh-fs-adapter.ts'
import { createDshMapRepository, releaseFailedCreateWithPorts } from '../map-repository.ts'
import type { TransactionPort } from '../transaction.ts'

export { releaseFailedCreateWithPorts }

export function transactionPort(
  ctx: Context,
  scope: WorkspaceFileScope,
  mapId: string,
  policy: SandboxExecutionPolicy,
): TransactionPort {
  // 回退必须在调用取消后仍能完成，不复用已取消的工具 signal。
  const signal = new AbortController().signal
  return createAtlasStorage(createDshWorkspaceFs(ctx, scope, signal, policy)).transactionPort(mapId)
}

export function releaseFailedCreate(
  ctx: Context,
  scope: WorkspaceFileScope,
  mapId: string,
  operationId: string,
  request: string,
  policy: SandboxExecutionPolicy,
  code: string,
) {
  const signal = new AbortController().signal
  return createDshMapRepository(ctx, scope, signal, policy).releaseFailedCreate(
    mapId,
    operationId,
    request,
    code,
  )
}
