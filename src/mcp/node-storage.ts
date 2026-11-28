import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  DRAFT_DSL_FILENAME,
  DRAFT_NOTES_SUBDIR,
  DRAFTS_DIR,
  DRAFTS_ROOT,
  formatDraftDirName,
  parseDraftRelativePath,
} from '../shared/draft-paths.ts'
import { emptyLibrary, librarySchema, type LibraryState, type MapLibrary } from '../shared/library.ts'
import { migrateLegacyLibrary } from '../shared/legacy-migrate.ts'
import { workspaceComparisonKey } from '../shared/workspace-path.ts'
import { cleanupCreateWithPorts } from '../server/cleanup-create.ts'
import { AtlasError, DATA_ROOT, isNotFoundError, localPath, mapPath, type MapFilePort } from '../server/map-files.ts'
import {
  MAX_DSL_FILE_BYTES,
  MAX_NOTE_FILE_BYTES,
  MAX_NOTES_DIR_TOTAL_BYTES,
  type DraftPort,
} from '../server/tools/draft-storage.ts'
import { releaseFailedCreateWithPorts } from '../server/tools/storage.ts'
import type { AtlasToolEnv } from '../server/tools/engine.ts'
import type { TransactionPort } from '../server/transaction.ts'

const MAX_FILE_BYTES = 64 * 1024 * 1024
const ASSET_JSON_PATTERN = /^assets\/[A-Za-z0-9_-]+\.image\.json$/
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/

function statVersion(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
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
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : ''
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

async function replaceAtomicVersion(targetAbs: string, text: string, expectedVersion: string): Promise<string> {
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
}

export function createNodeStorage(workspaceRoot: string, options: NodeStorageOptions = {}) {
  const readOnly = Boolean(options.readOnly)
  const signal = options.signal ?? new AbortController().signal
  let cachedWorkspaceReal: string | undefined

  async function workspaceReal(): Promise<string> {
    if (cachedWorkspaceReal) return cachedWorkspaceReal
    const resolved = await realpath(resolve(workspaceRoot))
    const info = await safeLstat(resolved)
    if (!info || !info.isDirectory()) {
      throw new AtlasError('path_outside_map', `工作区不是有效目录：${workspaceRoot}`)
    }
    cachedWorkspaceReal = resolved
    return resolved
  }

  async function resolveDataDir(): Promise<{ rootReal: string; dataAbs: string; dataReal: string }> {
    const rootReal = await workspaceReal()
    const dataAbs = join(rootReal, DATA_ROOT)
    const dataReal = await resolveRealWithMissingTail(dataAbs)
    if (!isContained(rootReal, dataReal, false)) {
      throw new AtlasError('path_outside_map', '地图数据目录越过工作区边界')
    }
    return { rootReal, dataAbs, dataReal }
  }

  async function resolveMapTarget(
    relPosixPath: string,
    mapId: string,
    opts?: { assetsOnly?: boolean; allowMapDir?: boolean; strictAssetJson?: boolean },
  ): Promise<{ targetAbs: string; targetReal: string; identity: string }> {
    const { dataReal } = await resolveDataDir()
    const rootReal = await workspaceReal()
    const mapRel = mapPath(mapId, '.')
    const mapAbs = toAbsFromRel(rootReal, mapRel)
    const mapReal = await resolveRealWithMissingTail(mapAbs)
    if (!isContained(dataReal, mapReal, false)) {
      throw new AtlasError('path_outside_map', `地图目录越过数据边界：${mapId}`)
    }
    const targetAbs = toAbsFromRel(rootReal, relPosixPath)
    const targetReal = await resolveRealWithMissingTail(targetAbs)
    if (!isContained(mapReal, targetReal, Boolean(opts?.allowMapDir))) {
      throw new AtlasError('path_outside_map', `真实路径越过地图边界：${relPosixPath}`)
    }
    if (opts?.assetsOnly || opts?.strictAssetJson) {
      const assetsAbs = toAbsFromRel(rootReal, mapPath(mapId, 'assets'))
      const assetsReal = await resolveRealWithMissingTail(assetsAbs)
      if (!isContained(mapReal, assetsReal, false) || !isContained(assetsReal, targetReal, false)) {
        throw new AtlasError('path_outside_map', `资源不在本图 assets：${relPosixPath}`)
      }
    }
    return { targetAbs, targetReal, identity: workspaceComparisonKey(targetReal) }
  }

  function createMapPort(opSignal: AbortSignal): MapFilePort {
    return {
      workspaceKey: resolve(workspaceRoot),
      async read(path, mapId, assetsOnly) {
        opSignal.throwIfAborted()
        const first = await resolveMapTarget(path, mapId, { assetsOnly })
        const before = await safeLstat(first.targetAbs)
        if (!before) {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        }
        if (!before.isFile()) {
          throw new AtlasError('path_outside_map', `读取目标必须为普通文件：${path}`)
        }
        if (before.size > BigInt(MAX_FILE_BYTES)) {
          throw new AtlasError('too_large', `${path} 超过插件单文件 64 MiB 上限`)
        }
        const buf = await readFile(first.targetAbs)
        if (buf.byteLength > MAX_FILE_BYTES) {
          throw new AtlasError('too_large', `${path} 超过插件单文件 64 MiB 上限`)
        }
        const after = await safeLstat(first.targetAbs)
        const second = await resolveMapTarget(path, mapId, { assetsOnly })
        if (!after || !after.isFile() || statVersion(after) !== statVersion(before) || second.identity !== first.identity) {
          throw new AtlasError('version_conflict', `${path} 读取期间身份或版本变化`)
        }
        return {
          bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
          version: statVersion(after),
          identity: second.identity,
        }
      },
      async verify(path, mapId, assetsOnly) {
        opSignal.throwIfAborted()
        const resolved = await resolveMapTarget(path, mapId, { assetsOnly })
        const info = await safeLstat(resolved.targetAbs)
        if (!info) {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        }
        if (!info.isFile()) {
          throw new AtlasError('path_outside_map', `目标必须为普通文件：${path}`)
        }
        return { version: statVersion(info), identity: resolved.identity }
      },
      async absent(path) {
        opSignal.throwIfAborted()
        const id = path.split('/')[1]
        const rootReal = await workspaceReal()
        const resolved = id
          ? await resolveMapTarget(path, id)
          : { targetAbs: toAbsFromRel(rootReal, path) }
        const info = await safeLstat(resolved.targetAbs)
        return info === null
      },
      async list() {
        opSignal.throwIfAborted()
        const { dataAbs } = await resolveDataDir()
        const info = await safeLstat(dataAbs)
        if (!info) return []
        if (!info.isDirectory()) {
          throw new AtlasError('invalid_data', '地图数据目录必须是普通目录')
        }
        const entries = await readdir(dataAbs, { withFileTypes: true })
        return entries.filter(e => e.isDirectory() && e.name !== DRAFTS_DIR).map(e => e.name)
      },
      async listEntries(id, relative) {
        opSignal.throwIfAborted()
        const rel = mapPath(id, relative)
        const resolved = await resolveMapTarget(rel, id, { allowMapDir: true })
        const dirInfo = await safeLstat(resolved.targetAbs)
        if (!dirInfo || !dirInfo.isDirectory()) {
          throw new AtlasError('invalid_data', '占位目录必须为普通目录')
        }
        const rawEntries = await readdir(resolved.targetAbs, { withFileTypes: true })
        const result: { name: string; type: string }[] = []
        for (const entry of rawEntries) {
          const entryType = entry.isFile()
            ? 'file'
            : entry.isDirectory()
              ? 'directory'
              : entry.isSymbolicLink()
                ? 'symlink'
                : 'other'
          const childInfo = await safeLstat(join(resolved.targetAbs, entry.name))
          const checkedType = !childInfo
            ? 'missing'
            : childInfo.isFile()
              ? 'file'
              : childInfo.isDirectory()
                ? 'directory'
                : childInfo.isSymbolicLink()
                  ? 'symlink'
                  : 'other'
          if (checkedType !== entryType) {
            throw new AtlasError('version_conflict', '占位目录含链接或读取期间发生变化')
          }
          result.push({ name: entry.name, type: checkedType })
        }
        return result
      },
      async writeLayout(id, text, expectedVersion) {
        opSignal.throwIfAborted()
        if (readOnly) throw new AtlasError('permission_denied', '只读模式不能保存布局')
        const rel = mapPath(id, 'layout.json')
        const resolved = await resolveMapTarget(rel, id)
        const existing = await safeLstat(resolved.targetAbs)
        if (existing && !existing.isFile()) {
          throw new AtlasError('path_outside_map', '布局目标必须是普通文件')
        }
        const currentVersion = existing ? statVersion(existing) : undefined
        if (currentVersion !== expectedVersion) {
          throw new AtlasError('version_conflict', '布局文件已变化')
        }
        if (existing) {
          await replaceAtomicVersion(resolved.targetAbs, text, currentVersion!)
        } else {
          await writeAtomicNew(resolved.targetAbs, text)
        }
      },
    }
  }

  function createTxPort(mapId: string): TransactionPort {
    async function target(path: string) {
      const relative = mapPath(mapId, path)
      const resolved = await resolveMapTarget(relative, mapId, {
        strictAssetJson: ASSET_JSON_PATTERN.test(path),
      })
      const entry = await safeLstat(resolved.targetAbs)
      if (entry && !entry.isFile()) {
        throw new AtlasError('path_outside_map', '写入目标必须为普通文件')
      }
      return resolved.targetAbs
    }

    return {
      async read(path) {
        const targetAbs = await target(path)
        const before = await safeLstat(targetAbs)
        if (!before) return null
        if (!before.isFile()) throw new AtlasError('path_outside_map', '读取目标必须为普通文件')
        const text = await readFile(targetAbs, 'utf8')
        const after = await safeLstat(targetAbs)
        if (!after || !after.isFile() || statVersion(after) !== statVersion(before)) {
          throw new AtlasError('version_conflict', '文件读取中变化')
        }
        return { text, version: statVersion(after) }
      },
      async put(path, text, version) {
        if (readOnly) throw new AtlasError('permission_denied', '只读模式不能写入文件')
        const targetAbs = await target(path)
        if (version === null) {
          return writeAtomicNew(targetAbs, text)
        }
        return replaceAtomicVersion(targetAbs, text, version)
      },
      async remove(path, version) {
        if (readOnly) throw new AtlasError('permission_denied', '只读模式不能删除文件')
        const targetAbs = await target(path)
        await deleteCheckedVersion(targetAbs, version)
      },
    }
  }

  async function readLibrary(): Promise<LibraryState> {
    signal.throwIfAborted()
    const { dataReal } = await resolveDataDir()
    const rootReal = await workspaceReal()
    const libraryAbs = toAbsFromRel(rootReal, `${DATA_ROOT}/library.json`)
    const libraryReal = await resolveRealWithMissingTail(libraryAbs)
    if (!isContained(dataReal, libraryReal, false)) {
      throw new AtlasError('path_outside_map', '目录索引越过工作区数据边界')
    }
    const before = await safeLstat(libraryAbs)
    if (!before) {
      return { data: emptyLibrary(), version: null, workspaceKey: resolve(workspaceRoot) }
    }
    if (!before.isFile()) {
      throw new AtlasError('invalid_data', '目录索引必须是普通文件')
    }
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(libraryAbs, 'utf8'))
    } catch (error) {
      if (isNotFoundError(error)) {
        return { data: emptyLibrary(), version: null, workspaceKey: resolve(workspaceRoot) }
      }
      throw error
    }
    const direct = librarySchema.safeParse(raw)
    let data: MapLibrary
    let legacyMigrated = false
    if (direct.success) {
      data = direct.data
    } else {
      const rescued = migrateLegacyLibrary(raw)
      if (!rescued) throw direct.error
      data = rescued.data
      legacyMigrated = rescued.changed
    }
    const after = await safeLstat(libraryAbs)
    if (!after || !after.isFile() || statVersion(after) !== statVersion(before)) {
      throw new AtlasError('version_conflict', '目录已变化，请刷新')
    }
    return {
      data,
      version: statVersion(after),
      workspaceKey: resolve(workspaceRoot),
      ...(legacyMigrated ? { legacyMigrated: true } : {}),
    }
  }

  function createDraftPort(): DraftPort {
    async function resolveDraftsRoot() {
      const { dataAbs, dataReal } = await resolveDataDir()
      const dataLstat = await safeLstat(dataAbs)
      if (dataLstat?.isSymbolicLink()) {
        throw new AtlasError('path_outside_map', '拒绝符号链接数据目录')
      }
      if (dataLstat && !dataLstat.isDirectory()) {
        throw new AtlasError('invalid_data', '地图数据目录必须是普通目录')
      }
      const draftsAbs = join(dataAbs, DRAFTS_DIR)
      const draftsLstat = await safeLstat(draftsAbs)
      if (draftsLstat?.isSymbolicLink()) {
        throw new AtlasError('path_outside_map', '拒绝符号链接草稿根目录')
      }
      if (draftsLstat && !draftsLstat.isDirectory()) {
        throw new AtlasError('invalid_data', '草稿根目录必须是普通目录')
      }
      const draftsReal = await resolveRealWithMissingTail(draftsAbs)
      if (!isContained(dataReal, draftsReal, false)) {
        throw new AtlasError('path_outside_map', '草稿根目录越过工作区数据边界')
      }
      return { draftsAbs, draftsReal, draftsLstat }
    }

    async function listExistingSubdirs(): Promise<string[]> {
      const { draftsAbs, draftsLstat } = await resolveDraftsRoot()
      if (!draftsLstat) return []
      const entries = await readdir(draftsAbs, { withFileTypes: true })
      return entries.map(e => e.name)
    }

    async function resolveDraftTarget(rawPath: string) {
      const parsed = parseDraftRelativePath(rawPath, resolve(workspaceRoot))
      if (!parsed.ok) throw new AtlasError(parsed.code, parsed.message)
      const { draftsAbs, draftsReal } = await resolveDraftsRoot()
      const subdirAbs = join(draftsAbs, parsed.value.subdir)
      const subdirLstat = await safeLstat(subdirAbs)
      if (subdirLstat?.isSymbolicLink()) {
        throw new AtlasError('path_outside_map', `拒绝符号链接草稿子目录：${parsed.value.draftDir}`)
      }
      if (subdirLstat && !subdirLstat.isDirectory()) {
        throw new AtlasError('invalid_data', `草稿子目录必须是普通目录：${parsed.value.draftDir}`)
      }
      const subdirReal = await resolveRealWithMissingTail(subdirAbs)
      if (!isContained(draftsReal, subdirReal, false)) {
        throw new AtlasError('path_outside_map', `草稿子目录越过边界：${parsed.value.draftDir}`)
      }
      const targetAbs = join(subdirAbs, ...parsed.value.innerPath.split('/'))
      const targetReal = await resolveRealWithMissingTail(targetAbs)
      if (!isContained(subdirReal, targetReal, false)) {
        throw new AtlasError('path_outside_map', `草稿路径越过子目录边界：${rawPath}`)
      }
      return { parsed: parsed.value, subdirAbs, subdirReal, targetAbs, targetReal }
    }

    return {
      async suggestDraftDir(topic, now) {
        signal.throwIfAborted()
        const existing = await listExistingSubdirs()
        return `${DRAFTS_ROOT}/${formatDraftDirName(topic, now, existing)}`
      },

      async saveDslDraft(topic, dslText, now) {
        signal.throwIfAborted()
        if (readOnly) throw new AtlasError('permission_denied', '只读模式不能创建草稿')
        if (Buffer.byteLength(dslText, 'utf8') > MAX_DSL_FILE_BYTES) {
          throw new AtlasError('resource_too_large', 'DSL 草稿超过 16 MiB 上限')
        }
        const { draftsAbs, draftsReal } = await resolveDraftsRoot()
        const existing = new Set(await listExistingSubdirs())

        for (let attempt = 0; attempt < 100; attempt++) {
          signal.throwIfAborted()
          const subdir = formatDraftDirName(topic, now, existing)
          const subdirAbs = join(draftsAbs, subdir)
          const subdirReal = await resolveRealWithMissingTail(subdirAbs)
          if (!isContained(draftsReal, subdirReal, false)) {
            throw new AtlasError('path_outside_map', `草稿子目录越界：${subdir}`)
          }
          const subdirLstat = await safeLstat(subdirAbs)
          if (subdirLstat) {
            existing.add(subdir)
            continue
          }
          const draftFileAbs = join(subdirAbs, DRAFT_DSL_FILENAME)
          const notesDirAbs = join(subdirAbs, DRAFT_NOTES_SUBDIR)
          await mkdir(subdirAbs, { recursive: true })
          let handle
          try {
            handle = await open(draftFileAbs, 'wx')
            await handle.writeFile(dslText, 'utf8')
          } catch (error) {
            if (fsErrorCode(error) === 'EEXIST') {
              existing.add(subdir)
              continue
            }
            throw error
          } finally {
            if (handle) await handle.close()
          }
          await mkdir(notesDirAbs, { recursive: true })
          const draftDir = `${DRAFTS_ROOT}/${subdir}`
          return {
            draftDir,
            draftFile: `${draftDir}/${DRAFT_DSL_FILENAME}`,
            notesDir: `${draftDir}/${DRAFT_NOTES_SUBDIR}`,
          }
        }
        throw new AtlasError('version_conflict', '无法为本次草稿分配可用目录，请稍后重试')
      },

      async readDslFile(rawPath) {
        signal.throwIfAborted()
        const { parsed, targetAbs } = await resolveDraftTarget(rawPath)
        const info = await safeLstat(targetAbs)
        if (!info) throw new AtlasError('invalid_data', `草稿结构文件不存在：${rawPath}`)
        if (info.isSymbolicLink()) throw new AtlasError('path_outside_map', `拒绝符号链接草稿文件：${rawPath}`)
        if (!info.isFile()) throw new AtlasError('invalid_data', `dslFile 必须是普通文件：${rawPath}`)
        if (info.size > BigInt(MAX_DSL_FILE_BYTES)) {
          throw new AtlasError('resource_too_large', `dslFile 超过 16 MiB 上限：${rawPath}`)
        }
        const raw = await readFile(targetAbs, 'utf8')
        if (Buffer.byteLength(raw, 'utf8') > MAX_DSL_FILE_BYTES) {
          throw new AtlasError('resource_too_large', `dslFile 超过 16 MiB 上限：${rawPath}`)
        }
        return {
          text: raw.replace(/^\uFEFF/, ''),
          draftDir: parsed.draftDir,
          draftFile: parsed.relativePath,
        }
      },

      async readNotesDir(rawPath) {
        signal.throwIfAborted()
        const { parsed, targetAbs, targetReal } = await resolveDraftTarget(rawPath)
        const info = await safeLstat(targetAbs)
        if (!info) throw new AtlasError('invalid_data', `notesDir 不存在：${rawPath}`)
        if (info.isSymbolicLink()) throw new AtlasError('path_outside_map', `拒绝符号链接 notesDir：${rawPath}`)
        if (!info.isDirectory()) throw new AtlasError('invalid_data', `notesDir 必须是目录：${rawPath}`)

        const entries = (await readdir(targetAbs, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
        const notes: Record<string, string> = {}
        const seenLower = new Set<string>()
        let totalBytes = 0

        for (const entry of entries) {
          if (!/\.md$/i.test(entry.name)) continue
          const childAbs = join(targetAbs, entry.name)
          const childRel = `${parsed.relativePath}/${entry.name}`
          const childInfo = await safeLstat(childAbs)
          if (childInfo?.isSymbolicLink()) {
            throw new AtlasError('path_outside_map', `拒绝符号链接笔记文件：${childRel}`)
          }
          if (!childInfo || !childInfo.isFile()) continue

          const nodeId = entry.name.replace(/\.md$/i, '')
          if (!NODE_ID_PATTERN.test(nodeId)) {
            throw new AtlasError('invalid_data', `notesDir 文件名对应的节点 ID 非法：${entry.name}`)
          }
          const keyLower = nodeId.toLowerCase()
          if (Object.hasOwn(notes, nodeId) || seenLower.has(keyLower)) {
            throw new AtlasError('invalid_data', `notesDir 存在重复节点笔记：${nodeId}`)
          }
          seenLower.add(keyLower)

          const childReal = await resolveRealWithMissingTail(childAbs)
          if (!isContained(targetReal, childReal, false)) {
            throw new AtlasError('path_outside_map', `笔记文件越过 notesDir 边界：${childRel}`)
          }
          if (childInfo.size > BigInt(MAX_NOTE_FILE_BYTES)) {
            throw new AtlasError('resource_too_large', `节点笔记 ${entry.name} 超过 4 MiB 上限`)
          }
          const content = (await readFile(childAbs, 'utf8')).replace(/^\uFEFF/, '')
          const byteLen = Buffer.byteLength(content, 'utf8')
          if (byteLen > MAX_NOTE_FILE_BYTES) {
            throw new AtlasError('resource_too_large', `节点笔记 ${entry.name} 超过 4 MiB 上限`)
          }
          if (content.trim().length === 0) {
            throw new AtlasError(
              'invalid_data',
              `笔记文件为空或仅含空白，禁止空文件（如需清空节点正文请改用 removeNoteIds）：${childRel}`,
              [{ path: childRel, code: 'empty_note_file', message: '笔记文件为空或仅含空白' }],
            )
          }
          totalBytes += byteLen
          if (totalBytes > MAX_NOTES_DIR_TOTAL_BYTES) {
            throw new AtlasError('resource_too_large', 'notesDir 笔记总大小超过 48 MiB 上限')
          }
          notes[nodeId] = content
        }

        return { notes, draftDir: parsed.draftDir, notesDir: parsed.relativePath }
      },
    }
  }

  const port = createMapPort(signal)
  const unabortablePort = createMapPort(new AbortController().signal)
  const drafts = createDraftPort()

  return {
    port,
    drafts,
    readLibrary,
    transactionPort: createTxPort,
    createEnv(): AtlasToolEnv {
      return {
        workspaceRoot: resolve(workspaceRoot),
        readOnly,
        signal,
        port,
        drafts,
        readLibrary,
        transactionPort: createTxPort,
        releaseFailedCreate: (mapId, operationId, request, code) =>
          releaseFailedCreateWithPorts(unabortablePort, createTxPort(mapId), mapId, operationId, request, code),
        cleanupCreate: (mapId, operationId) =>
          cleanupCreateWithPorts(unabortablePort, createTxPort(mapId), resolve(workspaceRoot), mapId, operationId, readOnly, signal),
      }
    },
  }
}

export function createNodeAtlasEnv(workspaceRoot: string, options: NodeStorageOptions = {}): AtlasToolEnv {
  return createNodeStorage(workspaceRoot, options).createEnv()
}
