import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import {
  AtlasError,
  MAX_FILE_BYTES,
  isAlreadyExistsError,
  isNotFoundError,
  type FsEntry,
  type FsEntryType,
  type WorkspaceFs,
} from './workspace-fs.ts'

const decodeUtf8 = (bytes: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true }).decode(bytes)

function toEntryType(raw: string): FsEntryType {
  if (raw === 'file' || raw === 'directory' || raw === 'symlink') return raw
  return 'other'
}

/**
 * Thin DSH host adapter satisfying `WorkspaceFs` over `ctx.fs` and `ctx.workspaceFiles`.
 */
export function createDshWorkspaceFs(
  ctx: Context,
  scope: WorkspaceFileScope,
  signal: AbortSignal,
  policy?: SandboxExecutionPolicy,
): WorkspaceFs {
  const anchorCache = new Map<string, Promise<FsTarget>>()

  const resolveCached = (relPath: string): Promise<FsTarget> => {
    const key = relPath || '.'
    let pending = anchorCache.get(key)
    if (!pending) {
      pending = (
        key === '.'
          ? ctx.fs.resolve(scope.workspaceRoot, { signal })
          : ctx.fs.resolve(key, { cwd: scope.workspaceRoot, signal })
      ).catch((err) => {
        anchorCache.delete(key)
        throw err
      })
      anchorCache.set(key, pending)
    }
    return pending
  }

  const resolveFresh = (relPath: string): Promise<FsTarget> =>
    !relPath || relPath === '.'
      ? ctx.fs.resolve(scope.workspaceRoot, { signal })
      : ctx.fs.resolve(relPath, { cwd: scope.workspaceRoot, signal })

  const readOnly = policy?.mode === 'read-only'

  return {
    workspaceKey: scope.workspaceRoot,
    readOnly,
    signal,

    async resolveContained(relPath, containerRelPath, options) {
      signal.throwIfAborted()
      const [container, target] = await Promise.all([
        resolveCached(containerRelPath),
        resolveFresh(relPath),
      ])
      if (
        !ctx.fs.contains(container, target) ||
        (!options?.allowEqual && target.targetKey === container.targetKey)
      ) {
        throw new AtlasError(
          'path_outside_map',
          options?.message ?? `真实路径越过边界：${relPath}`,
        )
      }
      return String(target.targetKey)
    },

    async lstat(relPath) {
      signal.throwIfAborted()
      if (typeof ctx.fs?.lstat !== 'function') return null
      const entry = await ctx.fs.lstat(relPath, { cwd: scope.workspaceRoot }, signal)
      if (!entry) return null
      return {
        type: toEntryType(entry.type),
        size: 'size' in entry && typeof (entry as { size?: unknown }).size === 'number'
          ? (entry as { size: number }).size
          : undefined,
      }
    },

    async stat(relPath) {
      signal.throwIfAborted()
      const target = await resolveFresh(relPath)
      if (typeof ctx.workspaceFiles?.stat === 'function') {
        try {
          const info = await ctx.workspaceFiles.stat(scope, relPath, signal)
          const size = 'size' in info && typeof (info as { size?: unknown }).size === 'number'
            ? (info as { size: number }).size
            : undefined
          return {
            type: 'file',
            version: String(info.version),
            identity: String(target.targetKey),
            ...(size !== undefined ? { size } : {}),
          }
        } catch (e) {
          if (isNotFoundError(e)) return null
          throw e
        }
      }
      if (typeof ctx.fs?.stat === 'function') {
        const info = await ctx.fs.stat(target, signal)
        if (!info) return null
        const rawType = 'type' in info && typeof (info as { type?: unknown }).type === 'string'
          ? (info as { type: string }).type
          : 'file'
        const rawSize = 'size' in info && typeof (info as { size?: unknown }).size === 'number'
          ? (info as { size: number }).size
          : undefined
        return {
          type: toEntryType(rawType),
          version: String(info.version),
          identity: String(target.targetKey),
          ...(rawSize !== undefined ? { size: rawSize } : {}),
        }
      }
      return null
    },

    async readBytes(relPath, options) {
      signal.throwIfAborted()
      const maxBytes = options?.maxBytes ?? MAX_FILE_BYTES
      const target = await resolveFresh(relPath)
      const chunks: Uint8Array[] = []
      let version: string | undefined
      let offset = 0
      while (true) {
        const page = await ctx.workspaceFiles.readBytes(
          scope,
          relPath,
          { range: { offset, length: 1024 * 1024 } },
          signal,
        )
        if (version !== undefined && version !== page.version) {
          throw new AtlasError('version_conflict', `${relPath} 在读取中发生变化`)
        }
        version = page.version
        chunks.push(page.data)
        offset += page.data.length
        if (offset > maxBytes) {
          throw new AtlasError('too_large', `${relPath} 超过插件单文件 64 MiB 上限`)
        }
        if (page.eof) break
        if (page.data.length === 0) {
          throw new AtlasError('storage_failure', `${relPath} 分页读取没有前进`)
        }
      }
      const bytes = new Uint8Array(offset)
      let cursor = 0
      for (const chunk of chunks) {
        bytes.set(chunk, cursor)
        cursor += chunk.length
      }
      const after = await ctx.workspaceFiles.stat(scope, relPath, signal)
      const afterTarget = await resolveFresh(relPath)
      if (after.version !== version || afterTarget.targetKey !== target.targetKey) {
        throw new AtlasError('version_conflict', `${relPath} 读取期间身份或版本变化`)
      }
      return {
        bytes,
        version: String(after.version),
        identity: String(target.targetKey),
      }
    },

    async readText(relPath, options) {
      signal.throwIfAborted()
      const maxBytes = options?.maxBytes
      const target = await resolveFresh(relPath)
      if (typeof ctx.fs?.readText === 'function' && typeof ctx.fs?.stat === 'function') {
        const before = await ctx.fs.stat(target, signal)
        if (!before) return null
        if (maxBytes !== undefined && typeof before.size === 'number' && before.size > maxBytes) {
          throw new AtlasError('resource_too_large', `${relPath} 超过体积上限`)
        }
        const text = await ctx.fs.readText(target, signal)
        if (maxBytes !== undefined && Buffer.byteLength(text, 'utf8') > maxBytes) {
          throw new AtlasError('resource_too_large', `${relPath} 超过体积上限`)
        }
        const after = await ctx.fs.stat(target, signal)
        if (!after || String(after.version) !== String(before.version)) {
          throw new AtlasError('version_conflict', '文件读取中变化')
        }
        return {
          text,
          version: String(after.version),
          identity: String(target.targetKey),
        }
      }
      try {
        const info = await this.stat(relPath)
        if (!info) return null
        if (maxBytes !== undefined && info.size !== undefined && info.size > maxBytes) {
          throw new AtlasError('resource_too_large', `${relPath} 超过体积上限`)
        }
        const rec = await this.readBytes(relPath, maxBytes !== undefined ? { maxBytes } : undefined)
        const text = decodeUtf8(rec.bytes)
        if (maxBytes !== undefined && Buffer.byteLength(text, 'utf8') > maxBytes) {
          throw new AtlasError('resource_too_large', `${relPath} 超过体积上限`)
        }
        return { text, version: rec.version, identity: rec.identity }
      } catch (e) {
        if (isNotFoundError(e)) return null
        throw e
      }
    },

    async listDir(relPath) {
      signal.throwIfAborted()
      try {
        if (typeof ctx.fs?.listDir === 'function') {
          const target = await resolveFresh(relPath)
          const entries = await ctx.fs.listDir(target, signal)
          return entries.map((e): FsEntry => ({ name: e.name, type: toEntryType(e.type) }))
        }
        const listing = await ctx.workspaceFiles.list(scope, relPath, signal)
        if (listing.truncated) {
          throw new AtlasError('too_large', '目录列举被宿主截断，请减少目录数量后重试')
        }
        return listing.entries.map((e): FsEntry => ({ name: e.name, type: toEntryType(e.type) }))
      } catch (e) {
        if (isNotFoundError(e)) return null
        throw e
      }
    },

    async ensureDir(relPath) {
      signal.throwIfAborted()
      if (readOnly) throw new AtlasError('permission_denied', '只读模式不能创建目录')
      const existing = await this.lstat(relPath)
      if (existing?.type === 'symlink') {
        throw new AtlasError('path_outside_map', `拒绝符号链接目录：${relPath}`)
      }
      if (existing?.type === 'directory') return
      if (existing) {
        throw new AtlasError('invalid_data', `目标必须是普通目录：${relPath}`)
      }
      // ctx.fs 无独立 mkdir 接口：通过创建并立即删除哨兵文件建立空目录。
      const initPath = `${relPath}/.init`
      const initTarget = await resolveFresh(initPath)
      const dirTarget = await resolveFresh(relPath)
      if (!ctx.fs.contains(dirTarget, initTarget) || initTarget.targetKey === dirTarget.targetKey) {
        throw new AtlasError('path_outside_map', `目录初始化目标越界：${relPath}`)
      }
      const written = await ctx.fs.writeText(initTarget, '', { kind: 'createIfAbsent' }, signal, policy)
      await ctx.fs.deleteFile(initTarget, { version: written.version }, signal, policy)
    },

    async writeIfMatch(relPath, text, expectedVersion) {
      signal.throwIfAborted()
      if (readOnly) throw new AtlasError('permission_denied', '只读模式不能写入文件')
      const target = await resolveFresh(relPath)
      try {
        const written = await ctx.fs.writeText(
          target,
          text,
          expectedVersion === null
            ? { kind: 'createIfAbsent' }
            : { kind: 'replaceIfVersion', version: expectedVersion as FsVersion },
          signal,
          policy,
        )
        return String(written.version)
      } catch (e) {
        if (isAlreadyExistsError(e)) {
          throw new AtlasError('version_conflict', e instanceof Error ? e.message : '条件写入冲突')
        }
        throw e
      }
    },

    async removeIfMatch(relPath, expectedVersion) {
      signal.throwIfAborted()
      if (readOnly) throw new AtlasError('permission_denied', '只读模式不能删除文件')
      const target = await resolveFresh(relPath)
      await ctx.fs.deleteFile(target, { version: expectedVersion as FsVersion }, signal, policy)
    },
  }
}
