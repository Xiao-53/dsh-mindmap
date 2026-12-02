import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createAtlasStorage } from '../server/atlas-storage.ts'
import { createMapRepository, defaultRepositoryCache, type MapRepositoryCache } from '../server/map-repository.ts'
import type { AtlasToolEnv } from '../server/tools/engine.ts'
import {
  AtlasError,
  MAX_FILE_BYTES,
  localPath,
  type FsEntry,
  type FsEntryType,
  type WorkspaceFs,
} from '../server/workspace-fs.ts'
import { workspaceComparisonKey } from '../shared/workspace-path.ts'

function statVersion(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

function toEntryType(st: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FsEntryType {
  if (st.isFile()) return 'file'
  if (st.isDirectory()) return 'directory'
  if (st.isSymbolicLink()) return 'symlink'
  return 'other'
}

function isContained(parentReal: string, childReal: string, allowEqual = false): boolean {
  const parent = workspaceComparisonKey(parentReal)
  const child = workspaceComparisonKey(childReal)
  if (!parent || !child) return false
  if (child === parent) return allowEqual
  const prefix = parent.endsWith('/') ? parent : `${parent}/`
  return child.startsWith(prefix)
}

function fsErrorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : ''
}

async function resolveRealWithMissingTail(absPath: string): Promise<string> {
  const normalized = resolve(absPath)
  try {
    return await realpath(normalized)
  } catch (error) {
    if (fsErrorCode(error) !== 'ENOENT') throw error
  }

  // 若目标本身是悬空符号链接，lstat 会命中且 isSymbolicLink() 为 true，直接拒绝。
  try {
    const entry = await lstat(normalized)
    if (entry.isSymbolicLink()) {
      throw new AtlasError('path_outside_map', `拒绝符号链接目标：${absPath}`)
    }
  } catch (error) {
    if (error instanceof AtlasError) throw error
    if (fsErrorCode(error) !== 'ENOENT') throw error
  }

  const missing: string[] = []
  let cursor = normalized
  while (true) {
    const parent = dirname(cursor)
    if (parent === cursor) {
      throw new AtlasError('path_outside_map', `无法解析真实路径：${absPath}`)
    }
    missing.unshift(basename(cursor))
    cursor = parent
    try {
      const existingReal = await realpath(cursor)
      return resolve(existingReal, ...missing)
    } catch (error) {
      if (fsErrorCode(error) !== 'ENOENT') throw error
      try {
        const entry = await lstat(cursor)
        if (entry.isSymbolicLink()) {
          throw new AtlasError('path_outside_map', `路径包含无效符号链接：${cursor}`)
        }
      } catch (lstatError) {
        if (lstatError instanceof AtlasError) throw lstatError
        if (fsErrorCode(lstatError) !== 'ENOENT') throw lstatError
      }
    }
  }
}

async function safeLstat(absPath: string): Promise<BigIntStats | null> {
  try {
    return await lstat(absPath, { bigint: true })
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return null
    throw error
  }
}

function toAbsFromRel(workspaceReal: string, relPosixPath: string): string {
  if (!relPosixPath || relPosixPath === '.') return workspaceReal
  const normalized = localPath(relPosixPath)
  return normalized === '.' ? workspaceReal : resolve(workspaceReal, ...normalized.split('/'))
}

async function writeAtomicNew(targetAbs: string, text: string): Promise<string> {
  await mkdir(dirname(targetAbs), { recursive: true })
  let handle
  try {
    handle = await open(targetAbs, 'wx')
    await handle.writeFile(text, 'utf8')
  } catch (error) {
    if (fsErrorCode(error) === 'EEXIST') {
      throw new AtlasError('version_conflict', '目标文件已存在')
    }
    throw error
  } finally {
    if (handle) await handle.close()
  }
  const written = await safeLstat(targetAbs)
  if (!written || !written.isFile()) {
    throw new AtlasError('version_conflict', '写入后目标文件状态异常')
  }
  return statVersion(written)
}

async function replaceAtomicVersion(
  targetAbs: string,
  text: string,
  expectedVersion: string,
): Promise<string> {
  const before = await safeLstat(targetAbs)
  if (!before || !before.isFile() || statVersion(before) !== expectedVersion) {
    throw new AtlasError('version_conflict', '文件已变化或不存在')
  }
  const tmpAbs = join(dirname(targetAbs), `.dsh-tmp-${randomUUID()}`)
  let handle
  try {
    handle = await open(tmpAbs, 'wx')
    await handle.writeFile(text, 'utf8')
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    await unlink(tmpAbs).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    const check = await safeLstat(targetAbs)
    if (!check || !check.isFile() || statVersion(check) !== expectedVersion) {
      throw new AtlasError('version_conflict', '文件在写入期间发生变化')
    }
    await rename(tmpAbs, targetAbs)
  } catch (error) {
    await unlink(tmpAbs).catch(() => {})
    throw error
  }
  const after = await safeLstat(targetAbs)
  if (!after || !after.isFile()) {
    throw new AtlasError('version_conflict', '替换后目标文件状态异常')
  }
  return statVersion(after)
}

async function deleteCheckedVersion(targetAbs: string, expectedVersion: string): Promise<void> {
  const before = await safeLstat(targetAbs)
  if (!before || !before.isFile() || statVersion(before) !== expectedVersion) {
    throw new AtlasError('version_conflict', '删除前文件版本已变化')
  }
  await unlink(targetAbs)
}

export interface NodeStorageOptions {
  readOnly?: boolean
  signal?: AbortSignal
  cache?: MapRepositoryCache
}

/**
 * Thin Node `node:fs/promises` adapter satisfying `WorkspaceFs`.
 * All storage business rules live in `src/server/atlas-storage.ts`.
 */
export function createNodeWorkspaceFs(
  workspaceRoot: string,
  options: { readOnly?: boolean; signal?: AbortSignal } = {},
): WorkspaceFs {
  const readOnly = Boolean(options.readOnly)
  const signal = options.signal ?? new AbortController().signal
  const workspaceKey = resolve(workspaceRoot)
  let cachedWorkspaceReal: string | undefined

  async function workspaceReal(): Promise<string> {
    if (cachedWorkspaceReal) return cachedWorkspaceReal
    const resolved = await realpath(workspaceKey)
    const info = await safeLstat(resolved)
    if (!info || !info.isDirectory()) {
      throw new AtlasError('path_outside_map', `工作区不是有效目录：${workspaceRoot}`)
    }
    cachedWorkspaceReal = resolved
    return resolved
  }

  return {
    workspaceKey,
    readOnly,
    signal,

    async resolveContained(relPath, containerRelPath, opts) {
      signal.throwIfAborted()
      const rootReal = await workspaceReal()
      const containerReal = await resolveRealWithMissingTail(toAbsFromRel(rootReal, containerRelPath))
      const targetReal = await resolveRealWithMissingTail(toAbsFromRel(rootReal, relPath))
      if (!isContained(containerReal, targetReal, Boolean(opts?.allowEqual))) {
        throw new AtlasError('path_outside_map', opts?.message ?? `真实路径越过边界：${relPath}`)
      }
      return workspaceComparisonKey(targetReal)
    },

    async lstat(relPath) {
      signal.throwIfAborted()
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      const st = await safeLstat(abs)
      if (!st) return null
      return { type: toEntryType(st), size: Number(st.size) }
    },

    async stat(relPath) {
      signal.throwIfAborted()
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      const st = await safeLstat(abs)
      if (!st) return null
      if (st.isSymbolicLink()) {
        throw new AtlasError('path_outside_map', `拒绝符号链接目标：${relPath}`)
      }
      const real = await resolveRealWithMissingTail(abs)
      return {
        type: toEntryType(st),
        version: statVersion(st),
        identity: workspaceComparisonKey(real),
        size: Number(st.size),
      }
    },

    async readBytes(relPath, opts) {
      signal.throwIfAborted()
      const maxBytes = opts?.maxBytes ?? MAX_FILE_BYTES
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      const before = await safeLstat(abs)
      if (!before) {
        throw Object.assign(new Error(`ENOENT: ${relPath}`), { code: 'ENOENT' })
      }
      if (!before.isFile()) {
        throw new AtlasError('path_outside_map', `读取目标必须为普通文件：${relPath}`)
      }
      if (before.size > BigInt(maxBytes)) {
        throw new AtlasError('too_large', `${relPath} 超过插件单文件 64 MiB 上限`)
      }
      const buf = await readFile(abs)
      if (buf.byteLength > maxBytes) {
        throw new AtlasError('too_large', `${relPath} 超过插件单文件 64 MiB 上限`)
      }
      const after = await safeLstat(abs)
      if (!after || !after.isFile() || statVersion(after) !== statVersion(before)) {
        throw new AtlasError('version_conflict', `${relPath} 读取期间身份或版本变化`)
      }
      const real = await resolveRealWithMissingTail(abs)
      return {
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        version: statVersion(after),
        identity: workspaceComparisonKey(real),
      }
    },

    async readText(relPath, opts) {
      signal.throwIfAborted()
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      const before = await safeLstat(abs)
      if (!before) return null
      if (!before.isFile()) {
        throw new AtlasError('path_outside_map', `读取目标必须为普通文件：${relPath}`)
      }
      if (opts?.maxBytes !== undefined && before.size > BigInt(opts.maxBytes)) {
        throw new AtlasError('resource_too_large', `${relPath} 超过体积上限`)
      }
      let text: string
      try {
        text = await readFile(abs, 'utf8')
      } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') return null
        throw error
      }
      if (opts?.maxBytes !== undefined && Buffer.byteLength(text, 'utf8') > opts.maxBytes) {
        throw new AtlasError('resource_too_large', `${relPath} 超过体积上限`)
      }
      const after = await safeLstat(abs)
      if (!after || !after.isFile() || statVersion(after) !== statVersion(before)) {
        throw new AtlasError('version_conflict', '文件读取中变化')
      }
      const real = await resolveRealWithMissingTail(abs)
      return {
        text,
        version: statVersion(after),
        identity: workspaceComparisonKey(real),
      }
    },

    async listDir(relPath) {
      signal.throwIfAborted()
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      const info = await safeLstat(abs)
      if (!info) return null
      if (!info.isDirectory()) {
        throw new AtlasError('invalid_data', `目标必须是普通目录：${relPath}`)
      }
      const entries = await readdir(abs, { withFileTypes: true })
      return entries.map((entry): FsEntry => ({ name: entry.name, type: toEntryType(entry) }))
    },

    async ensureDir(relPath) {
      signal.throwIfAborted()
      if (readOnly) throw new AtlasError('permission_denied', '只读模式不能创建目录')
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      const existing = await safeLstat(abs)
      if (existing?.isSymbolicLink()) {
        throw new AtlasError('path_outside_map', `拒绝符号链接目录：${relPath}`)
      }
      if (existing && !existing.isDirectory()) {
        throw new AtlasError('invalid_data', `目标必须是普通目录：${relPath}`)
      }
      await mkdir(abs, { recursive: true })
    },

    async writeIfMatch(relPath, text, expectedVersion) {
      signal.throwIfAborted()
      if (readOnly) throw new AtlasError('permission_denied', '只读模式不能写入文件')
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      return expectedVersion === null
        ? writeAtomicNew(abs, text)
        : replaceAtomicVersion(abs, text, expectedVersion)
    },

    async removeIfMatch(relPath, expectedVersion) {
      signal.throwIfAborted()
      if (readOnly) throw new AtlasError('permission_denied', '只读模式不能删除文件')
      const abs = toAbsFromRel(await workspaceReal(), relPath)
      await deleteCheckedVersion(abs, expectedVersion)
    },
  }
}

export function createNodeStorage(workspaceRoot: string, options: NodeStorageOptions = {}) {
  const readOnly = Boolean(options.readOnly)
  const signal = options.signal ?? new AbortController().signal
  const storage = createAtlasStorage(createNodeWorkspaceFs(workspaceRoot, { readOnly, signal }))
  const unabortableStorage = createAtlasStorage(
    createNodeWorkspaceFs(workspaceRoot, { readOnly, signal: new AbortController().signal }),
  )
  const repository = createMapRepository(storage, {
    unabortableStorage,
    cache: options.cache ?? defaultRepositoryCache,
    signal,
  })

  return {
    storage,
    repository,
    port: storage.mapPort,
    drafts: storage.drafts,
    readLibrary: () => storage.library.read(),
    transactionPort: (mapId: string) => unabortableStorage.transactionPort(mapId),
    createEnv(): AtlasToolEnv {
      return {
        workspaceRoot: storage.workspaceKey,
        readOnly,
        signal,
        repository,
        port: storage.mapPort,
        drafts: storage.drafts,
        readLibrary: () => storage.library.read(),
        transactionPort: (mapId) => unabortableStorage.transactionPort(mapId),
        releaseFailedCreate: (mapId, operationId, request, code) =>
          repository.releaseFailedCreate(mapId, operationId, request, code),
        cleanupCreate: (mapId, operationId) => repository.cleanupCreate(mapId, operationId),
      }
    },
  }
}

export function createNodeAtlasEnv(workspaceRoot: string, options: NodeStorageOptions = {}): AtlasToolEnv {
  return createNodeStorage(workspaceRoot, options).createEnv()
}
