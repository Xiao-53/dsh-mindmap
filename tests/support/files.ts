import { posix } from 'node:path'
import { createAtlasStorage, type FileRecord, type MapFilePort } from '../../src/server/atlas-storage.ts'
import { createMapRepository, MapRepositoryCache } from '../../src/server/map-repository.ts'
import {
  AtlasError,
  MAX_FILE_BYTES,
  localPath,
  mapPath,
  type FsEntry,
  type WorkspaceFs,
} from '../../src/server/workspace-fs.ts'
import { sampleMap } from './maps.ts'

/**
 * In-memory `WorkspaceFs` adapter for unit/integration testing without touching real disk.
 */
export class InMemoryFs implements WorkspaceFs {
  readonly workspaceKey: string
  readOnly = false
  files = new Map<string, { text: string; version: number; identity?: string }>()
  dirs = new Set<string>()
  symlinks = new Map<string, string>()
  failWrite = false
  onRead?: (path: string) => void
  onWrite?: (path: string, expected: string | null) => void
  private revision = 0

  constructor(workspace = 'workspace-a') {
    this.workspaceKey = workspace
  }

  private normalizeRel(relPath: string): string {
    if (!relPath || relPath === '.') return '.'
    return localPath(relPath)
  }

  private recordAncestors(relPath: string) {
    let cur = posix.dirname(relPath)
    while (cur && cur !== '.' && cur !== '/') {
      this.dirs.add(cur)
      const parent = posix.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }

  private hasDir(relPath: string): boolean {
    if (relPath === '.') return true
    if (this.dirs.has(relPath)) return true
    const prefix = `${relPath}/`
    for (const k of this.files.keys()) if (k.startsWith(prefix)) return true
    for (const d of this.dirs) if (d.startsWith(prefix)) return true
    return false
  }

  putRaw(relPath: string, text: string, identity?: string): string {
    const clean = this.normalizeRel(relPath)
    this.recordAncestors(clean)
    const version = ++this.revision
    this.files.set(clean, { text, version, identity })
    return String(version)
  }

  putMapFile(mapId: string, relInMap: string, text: string): string {
    return this.putRaw(mapPath(mapId, relInMap), text)
  }

  mkdirRaw(relPath: string) {
    const clean = this.normalizeRel(relPath)
    if (clean === '.') return
    this.dirs.add(clean)
    this.recordAncestors(clean)
  }

  async resolveContained(
    relPath: string,
    containerRelPath: string,
    options?: { allowEqual?: boolean; message?: string },
  ): Promise<string> {
    const rel = this.normalizeRel(relPath)
    const container = this.normalizeRel(containerRelPath)
    const resolveVirtual = (p: string): string => {
      if (p === '.') return `/${this.workspaceKey}`
      const parts = p.split('/')
      let acc = ''
      for (let i = 0; i < parts.length; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i]
        const target = this.symlinks.get(acc)
        if (target) {
          const rest = parts.slice(i + 1)
          return posix.normalize(rest.length ? `${target}/${rest.join('/')}` : target)
        }
      }
      return posix.normalize(`/${this.workspaceKey}/${p}`)
    }
    const containerKey = resolveVirtual(container)
    const targetKey = resolveVirtual(rel)
    const inside =
      targetKey === containerKey
        ? Boolean(options?.allowEqual)
        : targetKey.startsWith(`${containerKey}/`)
    if (!inside) {
      throw new AtlasError('path_outside_map', options?.message ?? `真实路径越过边界：${relPath}`)
    }
    return this.files.get(rel)?.identity ?? targetKey
  }

  async lstat(relPath: string) {
    const clean = this.normalizeRel(relPath)
    if (this.symlinks.has(clean)) return { type: 'symlink' as const }
    const file = this.files.get(clean)
    if (file) return { type: 'file' as const, size: Buffer.byteLength(file.text, 'utf8') }
    if (this.hasDir(clean)) return { type: 'directory' as const }
    return null
  }

  async stat(relPath: string) {
    const clean = this.normalizeRel(relPath)
    const file = this.files.get(clean)
    if (file) {
      return {
        type: 'file' as const,
        version: String(file.version),
        identity: file.identity ?? `/${this.workspaceKey}/${clean}`,
        size: Buffer.byteLength(file.text, 'utf8'),
      }
    }
    if (this.hasDir(clean)) {
      return {
        type: 'directory' as const,
        version: 'dir',
        identity: `/${this.workspaceKey}/${clean}`,
      }
    }
    return null
  }

  async readBytes(relPath: string, options?: { maxBytes?: number }) {
    const clean = this.normalizeRel(relPath)
    this.onRead?.(clean)
    const f = this.files.get(clean)
    if (!f) throw new AtlasError('workspace-file/not-found', `缺少 ${clean}`)
    const bytes = new TextEncoder().encode(f.text)
    if (bytes.byteLength > (options?.maxBytes ?? MAX_FILE_BYTES)) {
      throw new AtlasError('too_large', `${clean} 超过插件单文件上限`)
    }
    return {
      bytes,
      version: String(f.version),
      identity: f.identity ?? `/${this.workspaceKey}/${clean}`,
    }
  }

  async readText(relPath: string, options?: { maxBytes?: number }) {
    const clean = this.normalizeRel(relPath)
    const f = this.files.get(clean)
    if (!f) return null
    if (options?.maxBytes !== undefined && Buffer.byteLength(f.text, 'utf8') > options.maxBytes) {
      throw new AtlasError('resource_too_large', `${clean} 超过体积上限`)
    }
    return {
      text: f.text,
      version: String(f.version),
      identity: f.identity ?? `/${this.workspaceKey}/${clean}`,
    }
  }

  async listDir(relPath: string): Promise<readonly FsEntry[] | null> {
    const clean = this.normalizeRel(relPath)
    if (!this.hasDir(clean)) return null
    const prefix = clean === '.' ? '' : `${clean}/`
    const entries = new Map<string, FsEntry['type']>()
    for (const k of this.files.keys()) {
      if (prefix && !k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash < 0) entries.set(rest, 'file')
      else entries.set(rest.slice(0, slash), 'directory')
    }
    for (const d of this.dirs) {
      if (prefix && !d.startsWith(prefix)) continue
      const rest = d.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      const name = slash < 0 ? rest : rest.slice(0, slash)
      if (name && !entries.has(name)) entries.set(name, 'directory')
    }
    for (const s of this.symlinks.keys()) {
      if (prefix && !s.startsWith(prefix)) continue
      const rest = s.slice(prefix.length)
      if (!rest || rest.includes('/')) continue
      entries.set(rest, 'symlink')
    }
    return [...entries.entries()].map(([name, type]) => ({ name, type }))
  }

  async ensureDir(relPath: string) {
    if (this.readOnly || this.failWrite) {
      throw new AtlasError('permission_denied', '权限失败')
    }
    const clean = this.normalizeRel(relPath)
    if (this.symlinks.has(clean)) throw new AtlasError('path_outside_map', `拒绝符号链接目录：${clean}`)
    if (this.files.has(clean)) throw new AtlasError('invalid_data', `目标必须是普通目录：${clean}`)
    this.mkdirRaw(clean)
  }

  async writeIfMatch(relPath: string, text: string, expectedVersion: string | null): Promise<string> {
    if (this.readOnly || this.failWrite) {
      throw new AtlasError('permission_denied', '权限失败')
    }
    const clean = this.normalizeRel(relPath)
    this.onWrite?.(clean, expectedVersion)
    const current = this.files.get(clean)
    if (expectedVersion === null) {
      if (current) throw new AtlasError('version_conflict', '目标文件已存在')
    } else if (!current || String(current.version) !== expectedVersion) {
      throw new AtlasError('version_conflict', '文件已变化或不存在')
    }
    return this.putRaw(clean, text)
  }

  async removeIfMatch(relPath: string, expectedVersion: string): Promise<void> {
    if (this.readOnly || this.failWrite) {
      throw new AtlasError('permission_denied', '权限失败')
    }
    const clean = this.normalizeRel(relPath)
    const current = this.files.get(clean)
    if (!current || String(current.version) !== expectedVersion) {
      throw new AtlasError('version_conflict', '删除前文件版本已变化')
    }
    this.files.delete(clean)
  }
}

export function createMemoryRepository(workspace = 'workspace-a', cache = new MapRepositoryCache()) {
  const fs = new InMemoryFs(workspace)
  fs.putMapFile('map-a', 'map.json', JSON.stringify(sampleMap()))
  const storage = createAtlasStorage(fs)
  const repository = createMapRepository(storage, { cache })
  return { fs, storage, repository, cache }
}

/**
 * Lightweight MapFilePort test double kept compatible with existing refresh/reference tests.
 */
export class MemoryFiles implements MapFilePort {
  workspaceKey: string
  files = new Map<string, { text: string; version: number; identity?: string }>()
  onRead?: (path: string) => void

  constructor(workspace = 'workspace-a') {
    this.workspaceKey = workspace
    this.put('map.json', JSON.stringify(sampleMap()))
  }

  put(path: string, text: string) {
    const key = mapPath('map-a', path)
    this.files.set(key, {
      text,
      version: (this.files.get(key)?.version ?? 0) + 1,
    })
  }

  async read(path: string): Promise<FileRecord> {
    this.onRead?.(path)
    const f = this.files.get(path)
    if (!f) throw new AtlasError('workspace-file/not-found', `缺少 ${path}`)
    return {
      bytes: new TextEncoder().encode(f.text),
      version: String(f.version),
      identity: f.identity ?? `${this.workspaceKey}/${path}`,
    }
  }

  async absent(path: string) {
    return !this.files.has(path)
  }

  async list() {
    return ['map-a', 'unknown']
  }
}
