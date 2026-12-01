import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SnapshotLoader } from '../../src/client/refresh-map.ts'
import {
  initialReading,
  reconcileReading,
} from '../../src/client/reading-state.ts'
import { createHostFiles, readSnapshot } from '../../src/server/map-files.ts'
import { watchPaths } from '../../src/server/watch-map.ts'
import { commitEdit, readMapWithConditional } from '../../src/server/edit-service.ts'
import { EditSession } from '../../src/client/edit-session.ts'
import type { HostAdapter } from '../../src/client/host-adapter.ts'
import { posix } from 'node:path'
import { MemoryFiles } from '../support/files.ts'
test('10 次有效、10 次无效更新；仅完整有效候选替换，源文件不被改写', async () => {
  const files = new MemoryFiles()
  const loader = new SnapshotLoader()
  let valid = await loader.load(() => readSnapshot(files, 'map-a'))
  assert.ok(valid?.snapshot)
  for (let i = 0; i < 10; i++) {
    const map = structuredClone(valid!.snapshot!.map)
    map.title = `更新${i}`
    files.put('map.json', JSON.stringify(map))
    const start = performance.now()
    valid = await loader.load(() => readSnapshot(files, 'map-a'))
    assert.equal(valid?.snapshot?.map.title, `更新${i}`)
    assert.ok(performance.now() - start < 2000)
    const before = valid!.snapshot!.fingerprint
    files.put('map.json', '{invalid')
    const failed = await loader.load(() => readSnapshot(files, 'map-a'))
    assert.equal(failed?.stale, true)
    assert.equal(failed?.snapshot?.fingerprint, before)
    assert.ok(failed?.error)
    assert.equal(
      files.files.get('dsh-knowledge-maps/map-a/map.json')?.text,
      '{invalid',
    )
  }
})
test('初次失败无伪造快照，旧异步加载不能覆盖新图，取消后不发布', async () => {
  const loader = new SnapshotLoader()
  const result = await loader.load(async () => {
    throw new Error('无权限')
  })
  assert.equal(result?.snapshot, undefined)
  const snap = await readSnapshot(new MemoryFiles(), 'map-a')
  let finish!: (s: typeof snap) => void
  const old = loader.load(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const fresh = await loader.load(async () => ({ ...snap, fingerprint: 'new' }))
  finish(snap)
  assert.equal(await old, undefined)
  assert.equal(fresh?.snapshot?.fingerprint, 'new')
  const pending = loader.load(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  loader.cancel()
  finish(snap)
  assert.equal(await pending, undefined)
})
test('读取位置与手动相机保持，删除当前对象说明后降级，嵌套笔记逐级观察', async () => {
  const snapshot = await readSnapshot(new MemoryFiles(), 'map-a')
  const state = initialReading('workspace-a', 's1', snapshot.map)
  state.viewId = 'child'
  state.selectedNodeId = 'a'
  state.cameras.root = { x: 12, y: 40, zoom: 0.8 }
  state.detailScroll = 42
  assert.deepEqual(reconcileReading(state, snapshot.map).state, state)
  snapshot.map.views.pop()
  snapshot.map.nodes.shift()
  const next = reconcileReading(state, snapshot.map)
  assert.equal(next.state.viewId, 'root')
  assert.deepEqual(next.state.cameras, state.cameras)
  assert.ok(next.notice)
  snapshot.files.push({
    path: 'dsh-knowledge-maps/map-a/notes/deep/a.md',
    digest: 'x',
    version: '1',
  })
  const watched = watchPaths(snapshot)
  assert.ok(watched.length <= 16)
  assert.ok(watched.every(p => !p.endsWith('.json') && !p.endsWith('.md')))
  assert.ok(
    watched.includes('dsh-knowledge-maps/map-a/notes/deep'),
  )
  assert.ok(watched.includes('dsh-knowledge-maps/map-a/notes'))
  assert.equal(watched.some(p => p.includes('.transactions')), false)
})

test('016 US4: watchPaths 排除 .transactions，自身保存后 ifNoneMatch 静默跳过，外部修改 .md 触发刷新或冲突保护', async () => {
  const files = new Map<string, { text: string; version: string }>()
  let rev = 0
  const missing = () => Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })
  const setFile = (rel: string, text: string) => {
    const v = `v${++rev}`
    files.set(posix.normalize(`/ws-ref/${rel}`), { text, version: v })
    return v
  }
  const map = (await readSnapshot(new MemoryFiles(), 'map-a')).map
  map.nodes[0].notePath = 'notes/a.md'
  setFile('dsh-knowledge-maps/map-a/map.json', JSON.stringify(map, null, 2) + '\n')
  setFile('dsh-knowledge-maps/map-a/notes/a.md', '初始正文')
  const ctx: any = {
    sessions: new Map([['s-ref', { header: { cwd: '/ws-ref' }, mode: 'workspace-write' }]]),
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/ws-ref' }) },
    fs: {
      resolve: async (p: string, o?: any) => ({
        targetKey: posix.normalize(p.startsWith('/') ? p : `${o?.cwd ?? '/ws-ref'}/${p}`),
      }),
      contains: (a: any, b: any) => b.targetKey === a.targetKey || b.targetKey.startsWith(a.targetKey + '/'),
      lstat: async (p: string, o?: any) => {
        const full = posix.normalize(p.startsWith('/') ? p : `${o?.cwd ?? '/ws-ref'}/${p}`)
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
      writeText: async (t: any, text: string, intent: any) => {
        const old = files.get(t.targetKey)
        if (intent.kind === 'createIfAbsent' ? !!old : old?.version !== intent.version) throw new Error('guard conflict')
        const v = `v${++rev}`
        files.set(t.targetKey, { text, version: v })
        return { version: v }
      },
      deleteFile: async (t: any, g: any) => {
        assert.equal(files.get(t.targetKey)?.version, g.version)
        files.delete(t.targetKey)
      },
    },
    workspaceFiles: {
      stat: async (s: any, p: string) => {
        const f = files.get(posix.normalize(`${s.workspaceRoot}/${p}`))
        if (!f) throw missing()
        return { version: f.version }
      },
      readBytes: async (s: any, p: string, o: any) => {
        const f = files.get(posix.normalize(`${s.workspaceRoot}/${p}`))
        if (!f) throw missing()
        const all = new TextEncoder().encode(f.text)
        return { data: all.slice(o.range.offset, o.range.offset + o.range.length), version: f.version, eof: o.range.offset + o.range.length >= all.length }
      },
      list: async () => ({ entries: [{ name: 'map-a', type: 'directory' }], truncated: false }),
    },
  }
  const scope = { workspaceRoot: '/ws-ref', sessionId: 's-ref' } as any
  const policy = { mode: 'workspace-write', workspaceRoot: '/ws-ref' } as any
  const host = {
    read: async (mapId: string) => {
      const value = await readMapWithConditional(createHostFiles(ctx, scope, new AbortController().signal), scope.workspaceRoot, mapId, { omitResources: true })
      if ('notModified' in value) throw new Error('unexpected notModified')
      return value
    },
    readIfChanged: async (mapId: string, knownFingerprint: string) => {
      const value = await readMapWithConditional(createHostFiles(ctx, scope, new AbortController().signal), scope.workspaceRoot, mapId, { omitResources: true, ifNoneMatch: knownFingerprint })
      return 'notModified' in value ? { notModified: true as const, fingerprint: value.fingerprint } : { notModified: false as const, snapshot: value }
    },
    commitEdit: (req: any) => commitEdit(ctx, scope, { ...req, omitResources: true }, policy, new AbortController().signal),
  } as unknown as HostAdapter

  const initial = await host.read('map-a', new AbortController().signal)
  assert.equal(watchPaths(initial).some(p => p.includes('.transactions')), false)

  const session = new EditSession(host, initial)
  try {
    // 1) 自身静默保存后立即收到 watch 回声 -> ifNoneMatch 返回 notModified: true
    session.input({ ...session.details('a'), markdown: '本地保存正文' }, 'root')
    assert.equal(await session.flush(), true)
    const echo = await host.readIfChanged!('map-a', session.baseline.fingerprint, new AbortController().signal)
    assert.deepEqual(echo, { notModified: true, fingerprint: session.baseline.fingerprint })

    // 2) 空闲态外部编辑器修改磁盘 .md -> ifNoneMatch 返回最新快照并自动刷新
    setFile('dsh-knowledge-maps/map-a/notes/a.md', '外部编辑器更新')
    const ext1 = await host.readIfChanged!('map-a', session.baseline.fingerprint, new AbortController().signal)
    assert.equal(ext1.notModified, false)
    if (!ext1.notModified) session.accept(ext1.snapshot)
    assert.equal(session.status, 'clean')
    assert.equal(session.working.notes.a, '外部编辑器更新')

    // 3) 本地有未保存修改时外部再次写入 -> 保留本地副本并进入 conflict 保护
    session.input({ ...session.details('a'), markdown: '本地未落盘草稿' }, 'root')
    setFile('dsh-knowledge-maps/map-a/notes/a.md', '外部再次更新')
    const ext2 = await host.readIfChanged!('map-a', session.baseline.fingerprint, new AbortController().signal)
    assert.equal(ext2.notModified, false)
    if (!ext2.notModified) session.accept(ext2.snapshot)
    assert.equal(session.status, 'conflict')
    assert.equal(session.errorCode, 'version_conflict')
    assert.equal(session.draft?.edit.markdown, '本地未落盘草稿')
  } finally {
    session.dispose()
  }
})
