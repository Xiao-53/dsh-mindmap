import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { createAtlasStorage, type LibraryPort } from './atlas-storage.ts'
import { createDshWorkspaceFs } from './dsh-fs-adapter.ts'

export function libraryFiles(
  ctx: Context,
  scope: WorkspaceFileScope,
  signal: AbortSignal,
  policy?: SandboxExecutionPolicy,
): LibraryPort {
  return createAtlasStorage(createDshWorkspaceFs(ctx, scope, signal, policy)).library
}
