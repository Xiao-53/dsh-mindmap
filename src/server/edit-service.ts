import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { MapSnapshot } from '../shared/map-types.ts'
import type { MapFilePort } from './atlas-storage.ts'
import {
  createDshMapRepository,
  readMapWithConditionalFromPort,
  type EditRequest,
  type EditStatusRequest,
  type EditStatusResult,
  type MigrateLegacyRequest,
} from './map-repository.ts'

export {
  commitEditSchema,
  editSchema,
  editStatusSchema,
  fileMutations,
  migrateLegacySchema,
  overlayFiles,
  type Edit,
  type EditRequest,
  type EditStatusRequest,
  type EditStatusResult,
  type MemoryReceiptEntry,
  type MigrateLegacyRequest,
  type VerifiedSnapshotEntry,
} from './map-repository.ts'

export function readMapWithConditional(
  port: MapFilePort,
  workspaceRoot: string,
  mapId: string,
  options?: { omitResources?: boolean; ifNoneMatch?: string },
): Promise<MapSnapshot | { notModified: true; fingerprint: string }> {
  return readMapWithConditionalFromPort(port, workspaceRoot, mapId, options)
}

export function editStatus(
  ctx: Context,
  scope: WorkspaceFileScope,
  req: EditStatusRequest,
  signal: AbortSignal,
): Promise<EditStatusResult> {
  return createDshMapRepository(ctx, scope, signal).editStatus(req)
}

export function commitEdit(
  ctx: Context,
  scope: WorkspaceFileScope,
  req: EditRequest,
  policy: SandboxExecutionPolicy,
  signal: AbortSignal,
) {
  return createDshMapRepository(ctx, scope, signal, policy).commitEdit(req)
}

export function migrateLegacyMap(
  ctx: Context,
  scope: WorkspaceFileScope,
  req: MigrateLegacyRequest,
  policy: SandboxExecutionPolicy,
  signal: AbortSignal,
) {
  return createDshMapRepository(ctx, scope, signal, policy).migrateLegacyMap(req)
}
