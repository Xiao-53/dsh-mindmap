import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import {
  DATA_ROOT,
  DRAFT_DSL_FILENAME,
  DRAFT_NOTES_SUBDIR,
  DRAFTS_ROOT,
  formatDraftDirName,
  parseDraftRelativePath,
} from '../../shared/draft-paths.ts'
import { AtlasError, errorCode, isNotFoundError } from '../map-files.ts'

export const MAX_DSL_FILE_BYTES = 16 * 1024 * 1024
export const MAX_NOTE_FILE_BYTES = 4 * 1024 * 1024
export const MAX_NOTES_DIR_TOTAL_BYTES = 48 * 1024 * 1024
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/

export interface SavedDslDraft {
  draftDir: string
  draftFile: string
  notesDir: string
}

export interface ReadDslResult {
  text: string
  draftDir: string
  draftFile: string
}

export interface ReadNotesResult {
  notes: Record<string, string>
  draftDir: string
  notesDir: string
}

export interface DraftPort {
  suggestDraftDir(topic: string, now?: Date): Promise<string>
  saveDslDraft(topic: string, dslText: string, now?: Date): Promise<SavedDslDraft>
  readDslFile(rawPath: string): Promise<ReadDslResult>
  readNotesDir(rawPath: string): Promise<ReadNotesResult>
}

function isAlreadyExistsError(e: unknown): boolean {
  const code = errorCode(e)
  if (['FS_NOT_OBSERVED', 'EEXIST', 'version_conflict'].includes(code)) return true
  const msg = e instanceof Error ? e.message : String(e)
  return /FS_NOT_OBSERVED|EEXIST|already exists|guard conflict/i.test(msg)
}

export function createHostDrafts(
  ctx: Context,
  scope: WorkspaceFileScope,
  signal: AbortSignal,
  policy?: SandboxExecutionPolicy,
): DraftPort {
  async function ensureSafeAncestors(relSubdir?: string) {
    const root = await ctx.fs.resolve(scope.workspaceRoot, { signal })
    const data = await ctx.fs.resolve(DATA_ROOT, { cwd: scope.workspaceRoot, signal })
    const draftsRoot = await ctx.fs.resolve(DRAFTS_ROOT, { cwd: scope.workspaceRoot, signal })
    if (
      !ctx.fs.contains(root, data) ||
      data.targetKey === root.targetKey ||
      !ctx.fs.contains(data, draftsRoot) ||
      draftsRoot.targetKey === data.targetKey
    ) {
      throw new AtlasError('path_outside_map', '草稿目录越过工作区边界')
    }

    const dataLstat = await ctx.fs.lstat(DATA_ROOT, { cwd: scope.workspaceRoot }, signal)
    if (dataLstat?.type === 'symlink') throw new AtlasError('path_outside_map', '拒绝符号链接数据目录')
    if (dataLstat && dataLstat.type !== 'directory') throw new AtlasError('invalid_data', '地图数据目录必须是普通目录')

    const draftsLstat = await ctx.fs.lstat(DRAFTS_ROOT, { cwd: scope.workspaceRoot }, signal)
    if (draftsLstat?.type === 'symlink') throw new AtlasError('path_outside_map', '拒绝符号链接草稿根目录')
    if (draftsLstat && draftsLstat.type !== 'directory') throw new AtlasError('invalid_data', '草稿根目录必须是普通目录')

    let subdirTarget
    if (relSubdir) {
      subdirTarget = await ctx.fs.resolve(relSubdir, { cwd: scope.workspaceRoot, signal })
      if (!ctx.fs.contains(draftsRoot, subdirTarget) || subdirTarget.targetKey === draftsRoot.targetKey) {
        throw new AtlasError('path_outside_map', `草稿子目录越过边界：${relSubdir}`)
      }
      const subLstat = await ctx.fs.lstat(relSubdir, { cwd: scope.workspaceRoot }, signal)
      if (subLstat?.type === 'symlink') throw new AtlasError('path_outside_map', `拒绝符号链接草稿子目录：${relSubdir}`)
      if (subLstat && subLstat.type !== 'directory') throw new AtlasError('invalid_data', `草稿子目录必须是普通目录：${relSubdir}`)
    }
    return { root, data, draftsRoot, draftsLstat, subdirTarget }
  }

  async function listDraftSubdirs(): Promise<string[]> {
    const { draftsRoot, draftsLstat } = await ensureSafeAncestors()
    if (!draftsLstat) return []
    try {
      if (typeof ctx.fs.listDir === 'function') {
        const entries = await ctx.fs.listDir(draftsRoot, signal)
        return entries.map(e => e.name)
      }
      const listing = await ctx.workspaceFiles.list(scope, DRAFTS_ROOT, signal)
      if (listing.truncated) {
        throw new AtlasError('too_large', '草稿目录列举被宿主截断')
      }
      return listing.entries.map(e => e.name)
    } catch (e) {
      if (isNotFoundError(e)) return []
      throw e
    }
  }

  return {
    async suggestDraftDir(topic, now) {
      signal.throwIfAborted()
      const existing = await listDraftSubdirs()
      const subdir = formatDraftDirName(topic, now, existing)
      return `${DRAFTS_ROOT}/${subdir}`
    },

    async saveDslDraft(topic, dslText, now) {
      signal.throwIfAborted()
      if (Buffer.byteLength(dslText, 'utf8') > MAX_DSL_FILE_BYTES) {
        throw new AtlasError('resource_too_large', 'DSL 草稿超过 16 MiB 上限')
      }
      const existing = new Set(await listDraftSubdirs())
      for (let attempt = 0; attempt < 100; attempt++) {
        signal.throwIfAborted()
        const subdir = formatDraftDirName(topic, now, existing)
        const draftDir = `${DRAFTS_ROOT}/${subdir}`
        const draftFile = `${draftDir}/${DRAFT_DSL_FILENAME}`
        const notesDir = `${draftDir}/${DRAFT_NOTES_SUBDIR}`
        const { subdirTarget } = await ensureSafeAncestors(draftDir)

        const fileLstat = await ctx.fs.lstat(draftFile, { cwd: scope.workspaceRoot }, signal)
        if (fileLstat) {
          existing.add(subdir)
          continue
        }

        const fileTarget = await ctx.fs.resolve(draftFile, { cwd: scope.workspaceRoot, signal })
        if (!ctx.fs.contains(subdirTarget!, fileTarget) || fileTarget.targetKey === subdirTarget!.targetKey) {
          throw new AtlasError('path_outside_map', `草稿结构文件越界：${draftFile}`)
        }

        try {
          await ctx.fs.writeText(fileTarget, dslText, { kind: 'createIfAbsent' }, signal, policy)
        } catch (e) {
          if (isAlreadyExistsError(e)) {
            existing.add(subdir)
            continue
          }
          throw e
        }

        // ctx.fs 无独立 mkdir 接口：通过创建并立即删除哨兵文件建立空 notes/ 目录。
        const initPath = `${notesDir}/.init`
        const initTarget = await ctx.fs.resolve(initPath, { cwd: scope.workspaceRoot, signal })
        if (!ctx.fs.contains(subdirTarget!, initTarget) || initTarget.targetKey === subdirTarget!.targetKey) {
          throw new AtlasError('path_outside_map', `草稿笔记目录越界：${notesDir}`)
        }
        const notesLstat = await ctx.fs.lstat(notesDir, { cwd: scope.workspaceRoot }, signal)
        if (notesLstat?.type === 'symlink') {
          throw new AtlasError('path_outside_map', `拒绝符号链接草稿笔记目录：${notesDir}`)
        }
        if (!notesLstat) {
          const written = await ctx.fs.writeText(initTarget, '', { kind: 'createIfAbsent' }, signal, policy)
          await ctx.fs.deleteFile(initTarget, { version: written.version }, signal, policy)
        }
        return { draftDir, draftFile, notesDir }
      }
      throw new AtlasError('version_conflict', '无法为本次草稿分配可用目录，请稍后重试')
    },

    async readDslFile(rawPath) {
      signal.throwIfAborted()
      const parsed = parseDraftRelativePath(rawPath, scope.workspaceRoot)
      if (!parsed.ok) throw new AtlasError(parsed.code, parsed.message)
      const { relativePath, draftDir } = parsed.value
      const { subdirTarget } = await ensureSafeAncestors(draftDir)

      const entry = await ctx.fs.lstat(relativePath, { cwd: scope.workspaceRoot }, signal)
      if (!entry) throw new AtlasError('invalid_data', `草稿结构文件不存在：${rawPath}`)
      if (entry.type === 'symlink') throw new AtlasError('path_outside_map', `拒绝符号链接草稿文件：${rawPath}`)
      if (entry.type !== 'file') throw new AtlasError('invalid_data', `dslFile 必须是普通文件：${rawPath}`)

      const target = await ctx.fs.resolve(relativePath, { cwd: scope.workspaceRoot, signal })
      if (!ctx.fs.contains(subdirTarget!, target) || target.targetKey === subdirTarget!.targetKey) {
        throw new AtlasError('path_outside_map', `草稿结构文件越过边界：${rawPath}`)
      }
      const info = await ctx.fs.stat(target, signal)
      if (info?.size !== undefined && info.size > MAX_DSL_FILE_BYTES) {
        throw new AtlasError('resource_too_large', `dslFile 超过 16 MiB 上限：${rawPath}`)
      }
      const raw = await ctx.fs.readText(target, signal)
      if (Buffer.byteLength(raw, 'utf8') > MAX_DSL_FILE_BYTES) {
        throw new AtlasError('resource_too_large', `dslFile 超过 16 MiB 上限：${rawPath}`)
      }
      return {
        text: raw.replace(/^\uFEFF/, ''),
        draftDir,
        draftFile: relativePath,
      }
    },

    async readNotesDir(rawPath) {
      signal.throwIfAborted()
      const parsed = parseDraftRelativePath(rawPath, scope.workspaceRoot)
      if (!parsed.ok) throw new AtlasError(parsed.code, parsed.message)
      const { relativePath, draftDir } = parsed.value
      const { subdirTarget } = await ensureSafeAncestors(draftDir)

      const dirEntry = await ctx.fs.lstat(relativePath, { cwd: scope.workspaceRoot }, signal)
      if (!dirEntry) throw new AtlasError('invalid_data', `notesDir 不存在：${rawPath}`)
      if (dirEntry.type === 'symlink') throw new AtlasError('path_outside_map', `拒绝符号链接 notesDir：${rawPath}`)
      if (dirEntry.type !== 'directory') throw new AtlasError('invalid_data', `notesDir 必须是目录：${rawPath}`)

      const dirTarget = await ctx.fs.resolve(relativePath, { cwd: scope.workspaceRoot, signal })
      if (!ctx.fs.contains(subdirTarget!, dirTarget) || dirTarget.targetKey === subdirTarget!.targetKey) {
        throw new AtlasError('path_outside_map', `notesDir 越过草稿边界：${rawPath}`)
      }

      let rawEntries: { name: string; type: string }[]
      if (typeof ctx.fs.listDir === 'function') {
        rawEntries = (await ctx.fs.listDir(dirTarget, signal)).map(e => ({ name: e.name, type: e.type }))
      } else {
        const listing = await ctx.workspaceFiles.list(scope, relativePath, signal)
        if (listing.truncated) {
          throw new AtlasError('too_large', `notesDir 列举被宿主截断：${rawPath}`)
        }
        rawEntries = listing.entries.map(e => ({ name: e.name, type: e.type }))
      }
      rawEntries.sort((a, b) => a.name.localeCompare(b.name))

      const notes: Record<string, string> = {}
      const seenLower = new Set<string>()
      let totalBytes = 0

      for (const entry of rawEntries) {
        if (!/\.md$/i.test(entry.name)) continue
        const childRel = `${relativePath}/${entry.name}`
        const childLstat = await ctx.fs.lstat(childRel, { cwd: scope.workspaceRoot }, signal)
        if (childLstat?.type === 'symlink') {
          throw new AtlasError('path_outside_map', `拒绝符号链接笔记文件：${childRel}`)
        }
        if (!childLstat || childLstat.type !== 'file') continue

        const nodeId = entry.name.replace(/\.md$/i, '')
        if (!NODE_ID_PATTERN.test(nodeId)) {
          throw new AtlasError('invalid_data', `notesDir 文件名对应的节点 ID 非法：${entry.name}`)
        }
        const keyLower = nodeId.toLowerCase()
        if (Object.hasOwn(notes, nodeId) || seenLower.has(keyLower)) {
          throw new AtlasError('invalid_data', `notesDir 存在重复节点笔记：${nodeId}`)
        }
        seenLower.add(keyLower)

        const childTarget = await ctx.fs.resolve(childRel, { cwd: scope.workspaceRoot, signal })
        if (!ctx.fs.contains(dirTarget, childTarget) || childTarget.targetKey === dirTarget.targetKey) {
          throw new AtlasError('path_outside_map', `笔记文件越过 notesDir 边界：${childRel}`)
        }
        const st = await ctx.fs.stat(childTarget, signal)
        if (st?.size !== undefined && st.size > MAX_NOTE_FILE_BYTES) {
          throw new AtlasError('resource_too_large', `节点笔记 ${entry.name} 超过 4 MiB 上限`)
        }
        const content = (await ctx.fs.readText(childTarget, signal)).replace(/^\uFEFF/, '')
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

      return { notes, draftDir, notesDir: relativePath }
    },
  }
}
