import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { createDshMapRepository } from './map-repository.ts'

export function purgeMap(
  ctx: Context,
  scope: WorkspaceFileScope,
  id: string,
  policy: SandboxExecutionPolicy,
  signal: AbortSignal,
): Promise<void> {
  return createDshMapRepository(ctx, scope, signal, policy).purgeMap(id)
}
