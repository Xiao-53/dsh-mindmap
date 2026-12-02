import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { createDshWorkspaceFs } from './dsh-fs-adapter.ts'
import { createAtlasStorage, type MapFilePort } from './atlas-storage.ts'

export {
  AtlasError,
  DATA_ROOT,
  DRAFTS_DIR,
  MAX_FILE_BYTES,
  errorCode,
  isAlreadyExistsError,
  isNotFoundError,
  localPath,
  mapPath,
  type WorkspaceFs,
} from './workspace-fs.ts'

export {
  SNAPSHOT_CONCURRENCY,
  createAtlasStorage,
  inspectCreatePlaceholder,
  isCompactedEmptyDir,
  listMapHeaders,
  readNodeResources,
  readSnapshot,
  readSnapshotWithMeta,
  resolveImageAsset,
  resolveNoteAssetPath,
  runBounded,
  type AtlasStorage,
  type FileRecord,
  type MapFilePort,
  type SnapshotWithMeta,
} from './atlas-storage.ts'

export function createHostFiles(
  ctx: Context,
  scope: WorkspaceFileScope,
  signal: AbortSignal,
  policy?: SandboxExecutionPolicy,
): MapFilePort {
  return createAtlasStorage(createDshWorkspaceFs(ctx, scope, signal, policy)).mapPort
}
