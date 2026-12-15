import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reference } from '../support/reference.ts'
import { MemoryFiles } from '../support/files.ts'
import { readSnapshot } from '../../src/server/map-files.ts'
import { captureNoteGap } from '../../src/shared/note-position.ts'
import {
  encodeReference,
  decodeReference,
  serializeReference,
  createReferenceSource,
  type ReferenceSnapshot,
} from '../../src/client/reference-source.ts'
import { insertPending } from '../../src/client/insert-reference.ts'
import {
  resolveReference,
  uniqueSelection,
} from '../../src/client/reference-navigation.ts'
test('引用自包含保存、重载解码，发送序列化包含来源视图且不泄露内部路径', async () => {
  const ref = { ...reference(), originViewId: 'phase-eq' }
  const encoded = encodeReference(ref)
  assert.deepEqual(decodeReference(encoded), ref)
  const text = serializeReference(encoded)
  assert.ok(text.includes('E = mc²'))
  assert.ok(text.includes('物理 / 甲'))
  assert.ok(text.includes(`（地图 ${ref.mapId}，视图 phase-eq，节点 ${ref.nodeId}）`))
  assert.ok(!text.includes('resource://'))
  assert.ok(!text.includes('workspace-a'))
  assert.ok(!text.includes(ref.sessionId))
  const source = createReferenceSource(() => true)
  assert.equal(
    await source.codec!.serialize(encoded, new AbortController().signal),
    text,
  )
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(source.codec!.serialize(encoded, controller.signal))
})
test('节点、选文、图块与正文位置均带原工作目录插入，宿主收到完整快照', async () => {
  const base = reference()
  const gap = await captureNoteGap(base.text, base.mapId, base.nodeId, 0)
  assert.ok(gap)
  const snapshots: ReferenceSnapshot[] = [
    { ...base, kind: 'node' },
    { ...base, kind: 'selection' },
    { ...base, kind: 'plot', plotId: 'p1', plotContent: '{"version":1,"id":"p1","kind":"function","series":[{"expression":"x^2"}]}' },
    { ...base, kind: 'note-position', ...gap },
  ]
  for (const snapshot of snapshots) {
    const received: unknown[] = []
    const result = insertPending({ snapshot, sessionId: base.sessionId }, {
      sessionId: base.sessionId,
      alive: true,
      insert: (ref, workspaceKey) => {
        received.push([workspaceKey, decodeReference(ref.ref), ref.clipboardText])
        return true
      },
    })
    assert.equal(result.ok, true, snapshot.kind)
    assert.equal(result.pending, undefined)
    assert.match(result.message, /已加入输入框.*自行编辑并发送/)
    assert.deepEqual(received, [[base.workspaceKey, snapshot, snapshot.text]])
  }
})
test('会话切换、关闭、工作目录变化与输入框不可写均保留快照，恢复原上下文后手动重试', () => {
  const original = { snapshot: reference(), sessionId: 's1' }
  let pending = structuredClone(original)
  const attempts: string[] = []
  const inserted: ReferenceSnapshot[] = []
  const retry = (sessionId: string, alive: boolean, workspace: string, writable: boolean) =>
    insertPending(pending, {
      sessionId, alive,
      insert: (ref, workspaceKey) => {
        attempts.push(workspaceKey)
        if (workspaceKey !== workspace || !writable) return false
        inserted.push(decodeReference(ref.ref))
        return true
      },
    })
  for (const [sessionId, alive, workspace, writable, reason] of [
    ['s2', true, 'workspace-a', true, /原会话已切换或关闭/],
    ['s1', false, 'workspace-a', true, /原会话已切换或关闭/],
    ['s1', true, 'workspace-b', true, /会话工作目录已变更/],
    ['s1', true, 'workspace-a', false, /输入框暂不可写/],
  ] as const) {
    const result = retry(sessionId, alive, workspace, writable)
    assert.equal(result.ok, false)
    assert.deepEqual(result.pending, original)
    assert.match(result.message, reason)
    assert.match(result.message, /已保留.*原会话和原工作目录.*手动重试/)
    pending = result.pending
  }
  assert.deepEqual(attempts, ['workspace-a', 'workspace-a'])
  assert.deepEqual(inserted, [])
  const accepted = retry('s1', true, 'workspace-a', true)
  assert.equal(accepted.ok, true)
  assert.equal(accepted.pending, undefined)
  assert.deepEqual(inserted, [original.snapshot])
})
test('重复文字仅上下文唯一匹配才高亮，正文变化不改快照', () => {
  const ref = reference()
  assert.ok(uniqueSelection(`公式：${ref.text}。`, ref))
  assert.equal(
    uniqueSelection(`公式：${ref.text}。公式：${ref.text}。`, ref),
    undefined,
  )
  assert.equal(uniqueSelection('公式已改写', ref), undefined)
  assert.equal(ref.text, reference().text)
  assert.throws(() => decodeReference(encodeReference({ ...ref, text: '' })))
})
test('回跳优先原视图，同节点降级，节点/工作区失效不按标题猜测', async () => {
  const snap = await readSnapshot(new MemoryFiles(), 'map-a')
  const ref = reference()
  assert.equal(resolveReference(ref, snap).viewId, 'root')
  snap.map.views[0].occurrences = snap.map.views[0].occurrences.filter(
    (o) => o.nodeId !== 'a',
  )
  const fallback = resolveReference(ref, snap)
  assert.equal(fallback.viewId, 'child')
  assert.ok(fallback.message)
  snap.map.nodes[0].id = 'another'
  assert.equal(resolveReference(ref, snap).nodeId, undefined)
  assert.equal(
    resolveReference({ ...ref, workspaceKey: 'different' }, snap).nodeId,
    undefined,
  )
})
