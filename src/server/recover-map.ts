import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { RecoverMapResult } from '../shared/map-types.ts'
import { createDshMapRepository, type RecoverMapRequest } from './map-repository.ts'

export { recoverMapSchema, type RecoverMapRequest } from './map-repository.ts'

export function recoverMap(
  ctx: Context,
  scope: WorkspaceFileScope,
  req: RecoverMapRequest,
  policy: SandboxExecutionPolicy,
  signal: AbortSignal,
): Promise<RecoverMapResult> {
  return createDshMapRepository(ctx, scope, signal, policy).recoverMap(req)
}
