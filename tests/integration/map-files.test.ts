import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createHostFiles,
  readNodeResources,
  readSnapshot,
  readSnapshotWithMeta,
  listMaps,
  saveLayout,
  localPath,
} from '../../src/server/map-files.ts'
import { readMapWithConditional } from '../../src/server/edit-service.ts'
import { posix } from 'node:path'
import { MemoryFiles } from '../support/files.ts'
import { sampleMap } from '../support/maps.ts'
import { fillLayout } from '../../src/shared/layout.ts'
test('只列有效地图，未知目录不接管，跨工作区快照独立', async () => {
  const a = new MemoryFiles('a')
  const b = new MemoryFiles('b')
  const found = await listMaps(a)
  assert.deepEqual(
    found.maps.map((m) => m.id),
    ['map-a'],
  )
  assert.equal(found.diagnostics.length, 1)
  assert.notEqual(
    (await readSnapshot(a, 'map-a')).workspaceKey,
    (await readSnapshot(b, 'map-a')).workspaceKey,
  )
  assert.equal(a.files.size, 1)
})
test('缺失笔记与读取中途变化不发布快照', async () => {
  const p = new MemoryFiles()
  const m = sampleMap()
  m.nodes[0].notePath = 'notes/a.md'
  p.put('map.json', JSON.stringify(m))
  await assert.rejects(readSnapshot(p, 'map-a'), /缺少/)
  p.put('notes/a.md', '原始笔记')
  let count = 0
  p.onRead = (path) => {
    if (path.endsWith('map.json') && ++count === 2) p.put('notes/a.md', '变化')
  }
  await assert.rejects(readSnapshot(p, 'map-a'), /变化/)
})
test('笔记和资源纳入真实读集，layout 条件保存失败不改源文件', async () => {
  const p = new MemoryFiles()
  const m = sampleMap()
  m.nodes[0].notePath = 'notes/a.md'
  p.put('map.json', JSON.stringify(m))
  p.put('notes/a.md', '![图](../assets/a.png)')
  p.put('assets/a.png', 'bytes')
  const snap = await readSnapshot(p, 'map-a')
  assert.equal(snap.files.length, 3)
  assert.ok(snap.resources['a:../assets/a.png'])
  p.failWrite = true
  await assert.rejects(
    saveLayout(
      p,
      'map-a',
      snap.fingerprint,
      fillLayout(snap.map, undefined, {}),
    ),
    /权限/,
  )
  assert.equal(p.files.size, 3)
  p.failWrite = false
  p.put('notes/a.md', '变化')
  await assert.rejects(
    saveLayout(p, 'map-a', snap.fingerprint, {
      schemaVersion: 1,
      mapId: 'map-a',
      views: [],
    }),
    /内容已变化/,
  )
})
test('拒绝越界路径与指向其他工作区的符号链接真实目标', async () => {
  for (const path of [
    '../other',
    '/etc/passwd',
    'C:\\secret',
    'file:///secret',
    'a/../../b',
  ])
    assert.throws(() => localPath(path), /越界|非相对/)
  const fake = {
    fs: {
      resolve: async (path: string) => ({
        targetKey: path.includes('notes') ? '/outside/secret' : `/work/${path}`,
      }),
      contains: (a: any, b: any) =>
        b.targetKey.startsWith(a.targetKey + '/') ||
        a.targetKey === b.targetKey,
    },
  }
  // 工作区本身规范化成 /work；notes 模拟 resolve 已跟随越界符号链接。
  fake.fs.resolve = async (path) => ({
    targetKey:
      path === '/work'
        ? '/work'
        : path.includes('notes')
          ? '/outside/secret'
          : `/work/${path}`,
  })
  const port = createHostFiles(
    fake as any,
    { workspaceRoot: '/work', sessionId: 's' as any },
    new AbortController().signal,
  )
  await assert.rejects(
    port.read('dsh-knowledge-maps/map-a/notes/a.md', 'map-a'),
    /真实路径越过地图边界/,
  )
})
test('未恢复操作、错误布局禁止正常读取及自动覆盖', async () => {
  const p = new MemoryFiles()
  p.put('layout.json', '{wrong')
  await assert.rejects(readSnapshot(p, 'map-a'))
  assert.equal(
    p.files.get('dsh-knowledge-maps/map-a/layout.json')?.text,
    '{wrong',
  )
  p.files.delete('dsh-knowledge-maps/map-a/layout.json')
  p.put('.transactions/active.json', '{}')
  await assert.rejects(readSnapshot(p, 'map-a'), /待恢复/)
})
test('首期布局写入要求完整对应，禁止改动已有手动坐标', async () => {
  const port = new MemoryFiles()
  const snapshot = await readSnapshot(port, 'map-a')
  await assert.rejects(
    saveLayout(port, 'map-a', snapshot.fingerprint, {
      schemaVersion: 1,
      mapId: 'map-a',
      views: [],
    }),
    /一一对应/,
  )
  const initial = fillLayout(snapshot.map, undefined, {})
  initial.views[0].nodes[0].manual = true
  const saved = await saveLayout(port, 'map-a', snapshot.fingerprint, initial)
  const moved = structuredClone(initial)
  moved.views[0].nodes[0].x += 1
  await assert.rejects(
    saveLayout(port, 'map-a', saved.fingerprint, moved),
    /不能改动/,
  )
  assert.deepEqual((await readSnapshot(port, 'map-a')).layout, initial)
})

test('非图片本地链接不内联读取且已压实空目录静默忽略并统计容量', async () => {
  const port = new MemoryFiles()
  const map = sampleMap()
  map.nodes[0].notePath = 'notes/a.md'
  port.put('map.json', JSON.stringify(map))
  port.put('notes/a.md', '[PDF文档](../assets/doc.pdf)')
  const snap = await readSnapshot(port, 'map-a')
  assert.deepEqual({ ...snap.resources }, {})
  const listed = await listMaps(port, new Set(['unknown']))
  assert.deepEqual(listed.maps.map(m => m.id), ['map-a'])
  assert.equal(listed.diagnostics.length, 0)
  assert.equal(listed.capacity?.directoryCount, 2)
  assert.equal(listed.capacity?.retiredCount, 1)
  assert.equal(listed.capacity?.warningThreshold, 500)
})

test('omitResources 快照保留一致指纹并支持 readNodeResources 按节点懒加载图片', async () => {
  const port = new MemoryFiles()
  const map = sampleMap()
  map.nodes[0].notePath = 'notes/a.md'
  map.nodes[1].notePath = 'notes/b.md'
  port.put('map.json', JSON.stringify(map))
  port.put('notes/a.md', '![A图](../assets/a.png)')
  port.put('notes/b.md', '![B图](../assets/b.png)')
  port.put('assets/a.png', 'bytes-a')
  port.put('assets/b.png', 'bytes-b')
  const full = await readSnapshot(port, 'map-a', true)
  const lite = await readSnapshot(port, 'map-a', true, { omitResources: true })
  assert.equal(lite.fingerprint, full.fingerprint)
  assert.deepEqual(lite.files, full.files)
  assert.deepEqual({ ...lite.resources }, {})
  const onlyA = await readNodeResources(port, 'map-a', ['a'])
  assert.equal(onlyA.diagnostics.length, 0)
  assert.equal(onlyA.resources['a:../assets/a.png'], full.resources['a:../assets/a.png'])
  assert.equal(onlyA.resources['b:../assets/b.png'], undefined)
  const all = await readNodeResources(port, 'map-a')
  assert.deepEqual({ ...all.resources }, { ...full.resources })
})

test('016 US1: 45 节点并发 readSnapshotWithMeta 走轻量 verify 不双读，且 ifNoneMatch 命中零读盘、外部修改准确穿透', async () => {
  const files = new Map<string, { text: string; version: string }>()
  let rev = 0
  let readBytesCount = 0
  let statCount = 0
  const missing = () => Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })
  const put = (rel: string, text: string) => {
    files.set(posix.normalize(`/ws-fast/${rel}`), { text, version: `v${++rev}` })
  }
  const nodes = Array.from({ length: 45 }, (_, i) => ({
    id: `n${i}`,
    title: `节点 ${i}`,
    summary: `摘要 ${i}`,
    category: 'blue' as const,
    icon: 'book' as const,
    notePath: `notes/n${i}.md`,
  }))
  const map = {
    schemaVersion: 1 as const,
    id: 'big-map',
    title: '45 节点导图',
    rootViewId: 'root',
    nodes,
    views: [{
      id: 'root',
      title: '总览',
      parentViewId: null,
      groups: [],
      occurrences: nodes.map(n => ({ nodeId: n.id })),
      relationIds: [],
    }],
    relations: [],
  }
  put('dsh-knowledge-maps/big-map/map.json', JSON.stringify(map))
  for (const n of nodes) put(`dsh-knowledge-maps/big-map/${n.notePath}`, `# ${n.title}\n内容 ${n.id}`)

  const ctx: any = {
    sessions: new Map([['s-fast', { header: { cwd: '/ws-fast' }, mode: 'workspace-write' }]]),
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/ws-fast' }) },
    fs: {
      resolve: async (p: string, o?: any) => ({
        targetKey: posix.normalize(p.startsWith('/') ? p : `${o?.cwd ?? '/ws-fast'}/${p}`),
      }),
      contains: (a: any, b: any) => b.targetKey === a.targetKey || b.targetKey.startsWith(a.targetKey + '/'),
      lstat: async (p: string, o?: any) => {
        const full = posix.normalize(p.startsWith('/') ? p : `${o?.cwd ?? '/ws-fast'}/${p}`)
        return files.has(full) ? { type: 'file' } : undefined
      },
      stat: async (t: any) => {
        const f = files.get(t.targetKey)
        return f ? { type: 'file', version: f.version } : undefined
      },
      readText: async (t: any) => {
        const f = files.get(t.targetKey)
        if (!f) throw missing()
        return f.text
      },
    },
    workspaceFiles: {
      stat: async (s: any, p: string) => {
        statCount++
        const f = files.get(posix.normalize(`${s.workspaceRoot}/${p}`))
        if (!f) throw missing()
        return { version: f.version }
      },
      readBytes: async (s: any, p: string, o: any) => {
        readBytesCount++
        const f = files.get(posix.normalize(`${s.workspaceRoot}/${p}`))
        if (!f) throw missing()
        const all = new TextEncoder().encode(f.text)
        return {
          data: all.slice(o.range.offset, o.range.offset + o.range.length),
          version: f.version,
          eof: o.range.offset + o.range.length >= all.length,
        }
      },
      list: async () => ({ entries: [{ name: 'big-map', type: 'directory' }], truncated: false }),
    },
  }
  const scope = { workspaceRoot: '/ws-fast', sessionId: 's-fast' } as any
  const port = createHostFiles(ctx, scope, new AbortController().signal)

  // 1) readSnapshotWithMeta: 46 文件只各读 1 次 readBytes（不再整图双读），且顺序严格确定
  const meta = await readSnapshotWithMeta(port, 'big-map', false, { omitResources: true })
  assert.equal(meta.snapshot.files.length, 46)
  assert.equal(readBytesCount, 46, 'port.verify 存在时不应执行第二遍全量 readBytes')
  assert.equal(meta.identities.size, 46)
  assert.equal(meta.layoutAbsent, true)
  assert.equal(meta.snapshot.files[0].path, 'dsh-knowledge-maps/big-map/map.json')
  assert.equal(meta.snapshot.files[1].path, 'dsh-knowledge-maps/big-map/notes/n0.md')
  assert.equal(meta.snapshot.files[45].path, 'dsh-knowledge-maps/big-map/notes/n44.md')

  // 2) readMapWithConditional 暖缓存 + ifNoneMatch 条件读取零 readBytes
  const callRead = async (ifNoneMatch?: string) =>
    readMapWithConditional(
      createHostFiles(ctx, scope, new AbortController().signal),
      scope.workspaceRoot,
      'big-map',
      { omitResources: true, ...(ifNoneMatch ? { ifNoneMatch } : {}) },
    )
  const first = await callRead()
  assert.equal('notModified' in first, false)
  if ('notModified' in first) throw new Error('unexpected')
  assert.equal(first.fingerprint, meta.snapshot.fingerprint)
  readBytesCount = 0
  statCount = 0
  const hit = await callRead(first.fingerprint)
  assert.deepEqual(hit, { notModified: true, fingerprint: first.fingerprint })
  assert.equal(readBytesCount, 0, 'ifNoneMatch 命中缓存时不应触发任何 readBytes')
  assert.ok(statCount >= 46, '命中缓存前仍须执行全文件轻量 stat 复核')

  // 3) 外部直接修改磁盘笔记文件后，ifNoneMatch 必须穿透并返回最新完整快照
  put('dsh-knowledge-maps/big-map/notes/n10.md', '# 节点 10\n外部已修改')
  const updated = await callRead(first.fingerprint)
  assert.equal('notModified' in updated, false)
  if ('notModified' in updated) throw new Error('unexpected')
  assert.equal(updated.notes.n10, '# 节点 10\n外部已修改')
  assert.notEqual(updated.fingerprint, first.fingerprint)
})
