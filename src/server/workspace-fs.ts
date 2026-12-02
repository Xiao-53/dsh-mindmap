import { posix } from 'node:path'
import type { Diagnostic } from '../shared/map-types.ts'

export const DATA_ROOT = 'dsh-knowledge-maps'
export const DRAFTS_DIR = '.drafts'
export const MAX_FILE_BYTES = 64 * 1024 * 1024

export class AtlasError extends Error {
  code: string
  diagnostics: Diagnostic[]
  constructor(code: string, message: string, diagnostics: Diagnostic[] = []) {
    super(message)
    this.code = code
    this.diagnostics = diagnostics
  }
}

export const errorCode = (e: unknown): string =>
  typeof e === 'object' && e !== null && 'code' in e
    ? String((e as { code: unknown }).code)
    : e instanceof SyntaxError || (e instanceof Error && e.name === 'ZodError')
      ? 'invalid_data'
      : 'storage_failure'

export const isNotFoundError = (e: unknown): boolean => {
  const code = errorCode(e)
  if (['workspace-file/not-found', 'FS_NOT_FOUND', 'ENOENT'].includes(code)) return true
  const msg = e instanceof Error ? e.message : String(e)
  return /ENOENT|workspace-file\/not-found|FS_NOT_FOUND/i.test(msg)
}

export const isAlreadyExistsError = (e: unknown): boolean => {
  const code = errorCode(e)
  if (['FS_NOT_OBSERVED', 'EEXIST', 'version_conflict'].includes(code)) return true
  const msg = e instanceof Error ? e.message : String(e)
  return /FS_NOT_OBSERVED|EEXIST|already exists|guard conflict/i.test(msg)
}

export function localPath(path: string): string {
  const raw = path.replaceAll('\\', '/')
  if (
    !raw ||
    raw.includes('\0') ||
    raw.startsWith('/') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)
  ) {
    throw new AtlasError('path_outside_map', `拒绝非相对路径：${path}`)
  }
  const normalized = posix.normalize(raw)
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new AtlasError('path_outside_map', `路径越界：${path}`)
  }
  return normalized
}

export function mapPath(id: string, path: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new AtlasError('invalid_data', '地图身份非法')
  }
  const rel = localPath(path)
  return rel === '.' ? `${DATA_ROOT}/${id}` : `${DATA_ROOT}/${id}/${rel}`
}

export type FsEntryType = 'file' | 'directory' | 'symlink' | 'other'

export interface FsEntry {
  name: string
  type: FsEntryType
}

export interface FsLstatInfo {
  type: FsEntryType
  size?: number
}

export interface FsStatInfo {
  type: FsEntryType
  version: string
  identity: string
  size?: number
}

export interface FsBytesRecord {
  bytes: Uint8Array
  version: string
  identity: string
}

export interface FsTextRecord {
  text: string
  version: string
  identity: string
}

/**
 * Narrow host-agnostic filesystem seam for a single workspace root.
 * Implemented by three thin adapters:
 * 1. DSH host (`ctx.fs` + `ctx.workspaceFiles`)
 * 2. Node MCP (`node:fs/promises`)
 * 3. In-memory test fake (`InMemoryFs`)
 */
export interface WorkspaceFs {
  readonly workspaceKey: string
  readonly readOnly?: boolean
  readonly signal?: AbortSignal
  /**
   * Verify that `relPath` resolves inside `containerRelPath` (both workspace-relative POSIX paths, '.' = workspace root).
   * Returns canonical identity string for `relPath`.
   * Throws `AtlasError('path_outside_map', ...)` on traversal or symlink escape.
   */
  resolveContained(
    relPath: string,
    containerRelPath: string,
    options?: { allowEqual?: boolean; message?: string },
  ): Promise<string>
  /** Non-following lstat for a workspace-relative POSIX path; returns null when absent. */
  lstat(relPath: string): Promise<FsLstatInfo | null>
  /** Stat a file/entry for version + canonical identity (+ optional size); returns null when absent. */
  stat(relPath: string): Promise<FsStatInfo | null>
  /** Read raw bytes of a regular file with version-consistency check and byte limit. */
  readBytes(relPath: string, options?: { maxBytes?: number }): Promise<FsBytesRecord>
  /** Read UTF-8 text of a regular file with version-consistency check; returns null when absent. */
  readText(relPath: string, options?: { maxBytes?: number }): Promise<FsTextRecord | null>
  /** List direct entries of a directory; returns null when directory does not exist. */
  listDir(relPath: string): Promise<readonly FsEntry[] | null>
  /** Ensure a regular directory exists at `relPath`. */
  ensureDir(relPath: string): Promise<void>
  /**
   * Atomic conditional UTF-8 write:
   * - `expectedVersion === null` -> createIfAbsent
   * - `expectedVersion === string` -> replaceIfVersion
   * Returns new version string.
   */
  writeIfMatch(relPath: string, text: string, expectedVersion: string | null): Promise<string>
  /** Atomic conditional file deletion matching `expectedVersion`. */
  removeIfMatch(relPath: string, expectedVersion: string): Promise<void>
}
