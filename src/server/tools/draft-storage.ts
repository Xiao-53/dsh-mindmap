import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { createAtlasStorage, type DraftPort } from '../atlas-storage.ts'
import { createDshWorkspaceFs } from '../dsh-fs-adapter.ts'

export {
  MAX_DSL_FILE_BYTES,
  MAX_NOTE_FILE_BYTES,
  MAX_NOTES_DIR_TOTAL_BYTES,
  type DraftPort,
  type ReadDslResult,
  type ReadNotesResult,
  type SavedDslDraft,
} from '../atlas-storage.ts'

export function createHostDrafts(
  ctx: Context,
  scope: WorkspaceFileScope,
  signal: AbortSignal,
  policy?: SandboxExecutionPolicy,
): DraftPort {
  return createAtlasStorage(createDshWorkspaceFs(ctx, scope, signal, policy)).drafts
}
