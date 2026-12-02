import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import type { MapLayout, MapListing, MapSnapshot } from '../../src/shared/map-types.ts'
import {
  ReadingController,
  closeReadingControllers,
  disposeReadingControllers,
  type ReadingHost,
  type ReadingStoreActions,
} from '../../src/client/reading-controller.ts'
import { disposeEditSessions } from '../../src/client/edit-session.ts'
import type { ReadingStore } from '../../src/client/reading-state.ts'
import { sampleMap } from '../support/maps.ts'

function createTestSnapshot(id = 'map-a', fingerprint = 'fp-1'): MapSnapshot {
  const map = sampleMap()
  map.id = id
  const layout: MapLayout = {
    schemaVersion: 2,
    mapId: id,
    views: [
      {
        viewId: 'root',
        mode: 'vertical',
        nodes: [
          { nodeId: 'a', x: 60, y: 100, width: 236, manual: false },
          { nodeId: 'b', x: 360, y: 100, width: 236, manual: false },
        ],
        groups: [{ groupId: 'g1', x: 40, y: 50, width: 580, height: 180 }],
      },
      {
        viewId: 'child',
        mode: 'vertical',
        nodes: [{ nodeId: 'b', x: 60, y: 100, width: 236, manual: false }],
        groups: [],
      },
    ],
  }
  return {
    map,
    layout,
    notes: { a: '节点甲正文', b: '节点乙正文' },
    resources: {},
    files: [{ path: `dsh-knowledge-maps/${id}/map.json`, digest: fingerprint, version: 'v1' }],
    workspaceKey: 'ws-ctrl',
    fingerprint,
    writable: true,
  }
}

function createStoreHarness(selectedMapId?: string) {
  let store: ReadingStore = { selectedMapId, maps: {}, pending: {} }
  const actions: ReadingStoreActions = {
    selectMap: id => {
      store = { ...store, selectedMapId: id }
    },
    setReading: (key, value) => {
      store = { ...store, maps: { ...store.maps, [key]: value } }
    },
    setPending: (key, value) => {
      store = { ...store, pending: { ...store.pending, [key]: value } }
    },
    setCamera: (key, seed, viewId, camera) => {
      const current = store.maps[key] ?? seed
      store = {
        ...store,
        maps: { ...store.maps, [key]: { ...current, cameras: { ...current.cameras, [viewId]: camera } } },
      }
    },
  }
  return {
    getStore: () => store,
    actions,
  }
}

function installBeforeUnloadStub() {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const listeners = new Set<(event: Event) => void>()
  const stubWindow = {
    addEventListener(type: string, listener: (event: Event) => void) {
      if (type === 'beforeunload') listeners.add(listener)
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      if (type === 'beforeunload') listeners.delete(listener)
    },
    dispatchBeforeUnload() {
      let prevented = false
      const event = {
        preventDefault() {
          prevented = true
        },
        returnValue: undefined as unknown,
      } as unknown as Event
      for (const fn of [...listeners]) fn(event)
      return prevented
    },
    listenerCount() {
      return listeners.size
    },
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: stubWindow,
  })
  return {
    stubWindow,
    restore() {
      if (original) Object.defineProperty(globalThis, 'window', original)
      else Reflect.deleteProperty(globalThis, 'window')
    },
  }
}

test('ReadingController: guard() 离开前刷落未提交的拖拽布局草稿，失败时拦停并支持重试落盘', async () => {
  const { restore } = installBeforeUnloadStub()
  let snapshot = createTestSnapshot('map-guard', 'fp-1')
  const commits: Array<{ viewId: string; x: number; y: number; manual: boolean }> = []
  let failNextCommit = false
  let seq = 0

  const host: ReadingHost = {
    list: async () => ({ maps: [{ id: snapshot.map.id, title: snapshot.map.title }], diagnostics: [] }),
    read: async () => snapshot,
    editStatus: async () => ({ state: 'not_found', snapshot }),
    commitEdit: async req => {
      if (failNextCommit) {
        failNextCommit = false
        throw Object.assign(new Error('磁盘临时写入失败'), { code: 'storage_failure' })
      }
      if (req.edit.kind === 'layout') {
        const moved = req.edit.layout.nodes.find(n => n.nodeId === 'a')!
        commits.push({ viewId: req.edit.viewId, x: moved.x, y: moved.y, manual: moved.manual })
        const nextLayout: MapLayout = {
          schemaVersion: 2,
          mapId: snapshot.map.id,
          views: [
            ...(snapshot.layout?.views ?? []).filter(v => v.viewId !== req.edit.viewId),
            req.edit.layout,
          ],
        }
        snapshot = { ...snapshot, layout: nextLayout, fingerprint: `fp-${++seq}` }
      }
      return { snapshot, committedFingerprint: snapshot.fingerprint, noChange: false }
    },
  }

  const harness = createStoreHarness('map-guard')
  const controller = new ReadingController({
    sessionId: 's-guard',
    host,
    actions: harness.actions,
    callbacks: { onLibrary: () => {} },
    initialStore: harness.getStore(),
    initialMapId: 'map-guard',
    initialListing: { maps: [{ id: 'map-guard', title: snapshot.map.title }], diagnostics: [] },
  })

  try {
    await controller.load()
    assert.equal(controller.getSnapshot().snapshot?.map.id, 'map-guard')

    // 1) 拖拽节点但不先调 commitDrag，直接触发 guard() 离开 -> 必须先刷落布局坐标再放行
    controller.startDrag()
    controller.moveNode('a', 180, 220)
    assert.equal(controller.getSnapshot().hasDragDraft, true)
    assert.equal(
      controller.getSnapshot().layout?.views.find(v => v.viewId === 'root')?.nodes.find(n => n.nodeId === 'a')?.x,
      180,
    )

    let left = false
    const allowed = await controller.guard(() => {
      left = true
    })
    assert.equal(allowed, true)
    assert.equal(left, true)
    assert.equal(commits.length, 1)
    assert.deepEqual(commits[0], { viewId: 'root', x: 180, y: 220, manual: true })
    assert.equal(controller.getSnapshot().hasDragDraft, false)
    assert.equal(controller.hasUnsavedChanges(), false)

    // 2) 再次拖拽后模拟落盘失败 -> guard() 拦停并挂起 leaveAction，坐标保留在 EditSession，retryLeave() 成功后放行
    failNextCommit = true
    controller.startDrag()
    controller.moveNode('a', 260, 310)
    let leftAfterRetry = false
    const blocked = await controller.guard(() => {
      leftAfterRetry = true
    })
    assert.equal(blocked, false)
    assert.equal(leftAfterRetry, false)
    assert.ok(controller.getSnapshot().leaveAction)
    assert.ok(controller.getSnapshot().saveError.includes('磁盘临时写入失败'))

    await controller.retryLeave()
    assert.equal(leftAfterRetry, true)
    assert.equal(controller.getSnapshot().leaveAction, undefined)
    assert.deepEqual(commits.at(-1), { viewId: 'root', x: 260, y: 310, manual: true })
    assert.equal(controller.hasUnsavedChanges(), false)
  } finally {
    controller.dispose()
    disposeEditSessions()
    disposeReadingControllers()
    restore()
  }
})

test('ReadingController: 修复 retainedLayouts 导致的 beforeunload 泄漏（取消拖拽、落盘、关闭会话、销毁均精准卸载监听）', async () => {
  const { stubWindow, restore } = installBeforeUnloadStub()
  let snapshot = createTestSnapshot('map-leak', 'fp-1')
  let seq = 0

  const host: ReadingHost = {
    list: async () => ({ maps: [{ id: snapshot.map.id, title: snapshot.map.title }], diagnostics: [] }),
    read: async () => snapshot,
    editStatus: async () => ({ state: 'not_found', snapshot }),
    commitEdit: async req => {
      if (req.edit.kind === 'layout') {
        const nextLayout: MapLayout = {
          schemaVersion: 2,
          mapId: snapshot.map.id,
          views: [
            ...(snapshot.layout?.views ?? []).filter(v => v.viewId !== req.edit.viewId),
            req.edit.layout,
          ],
        }
        snapshot = { ...snapshot, layout: nextLayout, fingerprint: `fp-${++seq}` }
      }
      return { snapshot, committedFingerprint: snapshot.fingerprint, noChange: false }
    },
  }

  const makeController = (sessionId: string) => {
    const harness = createStoreHarness('map-leak')
    return new ReadingController({
      sessionId,
      host,
      actions: harness.actions,
      callbacks: { onLibrary: () => {} },
      initialStore: harness.getStore(),
      initialMapId: 'map-leak',
      initialListing: { maps: [{ id: 'map-leak', title: snapshot.map.title }], diagnostics: [] },
    })
  }

  try {
    // 1) 干净态无 beforeunload 监听；拖动中挂起，取消拖动（未 commit 直接 endDrag）后立刻解除
    const c1 = makeController('s-leak-1')
    await c1.load()
    assert.equal(stubWindow.listenerCount(), 0)
    assert.equal(stubWindow.dispatchBeforeUnload(), false)

    c1.startDrag()
    c1.moveNode('a', 150, 140)
    assert.equal(stubWindow.listenerCount(), 1)
    assert.equal(stubWindow.dispatchBeforeUnload(), true)

    c1.endDrag()
    assert.equal(c1.getSnapshot().hasDragDraft, false)
    assert.equal(stubWindow.listenerCount(), 0)
    assert.equal(stubWindow.dispatchBeforeUnload(), false)

    // 2) 拖动中直接 dispose() -> 立刻解除 beforeunload，绝不残留
    c1.startDrag()
    c1.moveNode('a', 170, 160)
    assert.equal(stubWindow.listenerCount(), 1)
    c1.dispose()
    assert.equal(stubWindow.listenerCount(), 0)
    assert.equal(stubWindow.dispatchBeforeUnload(), false)

    // 3) 拖动中触发侧栏会话关闭 closeReadingControllers(sessionId) -> 立刻解除 beforeunload
    const c2 = makeController('s-leak-2')
    await c2.load()
    c2.startDrag()
    c2.moveNode('a', 210, 190)
    assert.equal(stubWindow.listenerCount(), 1)
    closeReadingControllers('s-leak-2')
    assert.equal(stubWindow.listenerCount(), 0)
    assert.equal(stubWindow.dispatchBeforeUnload(), false)
    c2.dispose()

    // 4) 正常提交拖拽并保存完成后 -> 立刻解除 beforeunload
    const c3 = makeController('s-leak-3')
    await c3.load()
    c3.startDrag()
    c3.moveNode('a', 240, 210)
    assert.equal(stubWindow.dispatchBeforeUnload(), true)
    await c3.saveLayoutNow()
    assert.equal(stubWindow.listenerCount(), 0)
    assert.equal(stubWindow.dispatchBeforeUnload(), false)
    c3.dispose()
  } finally {
    disposeEditSessions()
    disposeReadingControllers()
    restore()
  }
})

test('ReadingController: 单源拖拽草稿与外部 watch 刷新协同不丢坐标、无双份 listing 抓取', async () => {
  const { restore } = installBeforeUnloadStub()
  let snapshot = createTestSnapshot('map-sync', 'fp-1')
  let listCalls = 0
  let watchCallback: (() => void) | undefined
  let seq = 1

  const host: ReadingHost = {
    list: async () => {
      listCalls++
      return { maps: [{ id: snapshot.map.id, title: snapshot.map.title }], diagnostics: [] }
    },
    read: async () => snapshot,
    readIfChanged: async (_mapId, knownFp) => {
      if (knownFp === snapshot.fingerprint) return { notModified: true, fingerprint: snapshot.fingerprint }
      return { notModified: false, snapshot }
    },
    commitEdit: async req => {
      if (req.edit.kind === 'layout') {
        const nextLayout: MapLayout = {
          schemaVersion: 2,
          mapId: snapshot.map.id,
          views: [
            ...(snapshot.layout?.views ?? []).filter(v => v.viewId !== req.edit.viewId),
            req.edit.layout,
          ],
        }
        snapshot = { ...snapshot, layout: nextLayout, fingerprint: `fp-${++seq}` }
      }
      return { snapshot, committedFingerprint: snapshot.fingerprint, noChange: false }
    },
    watch: (_snap, onChange) => {
      watchCallback = onChange
      return () => {
        watchCallback = undefined
      }
    },
  }

  const sharedListing: MapListing = {
    maps: [{ id: 'map-sync', title: snapshot.map.title }],
    diagnostics: [],
  }
  const harness = createStoreHarness('map-sync')
  const controller = new ReadingController({
    sessionId: 's-sync',
    host,
    actions: harness.actions,
    callbacks: { onLibrary: () => {} },
    initialStore: harness.getStore(),
    initialMapId: 'map-sync',
    initialListing: sharedListing,
  })

  try {
    controller.ensureInitialListing()
    await controller.load()
    assert.equal(listCalls, 0, '由父层提供 listing 时不得重复触发 host.list()')

    // 单源拖拽提交后收到自身 watch 回声 -> 静默跳过且保留精确坐标
    controller.startDrag()
    controller.moveNode('a', 310, 260)
    await controller.saveLayoutNow()
    assert.equal(controller.getSnapshot().hasDragDraft, false)
    assert.equal(
      controller.getSnapshot().layout?.views.find(v => v.viewId === 'root')?.nodes.find(n => n.nodeId === 'a')?.x,
      310,
    )
    assert.ok(watchCallback)
    watchCallback!()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(controller.getSnapshot().editorStatus, 'clean')
    assert.equal(
      controller.getSnapshot().layout?.views.find(v => v.viewId === 'root')?.nodes.find(n => n.nodeId === 'a')?.x,
      310,
    )

    // 独立模式（不提供 initialListing）仍会在启动时拉取一次目录
    const standaloneHarness = createStoreHarness(undefined)
    const standalone = new ReadingController({
      sessionId: 's-standalone',
      host,
      actions: standaloneHarness.actions,
      callbacks: { onLibrary: () => {} },
      initialStore: standaloneHarness.getStore(),
    })
    standalone.ensureInitialListing()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(listCalls, 1)
    assert.equal(standaloneHarness.getStore().selectedMapId, 'map-sync')
    standalone.dispose()
  } finally {
    controller.dispose()
    disposeEditSessions()
    disposeReadingControllers()
    restore()
  }
})

test('样式架构契约：已移除 prototype.css，atlas.css 与 dark.css 完整保留 Wave 1 公开语义变量且 dark.css 精简为 Token 重赋值', async () => {
  await assert.rejects(access('src/client/styles/prototype.css'))
  const atlasCss = await readFile('src/client/styles/atlas.css', 'utf8')
  const darkCss = await readFile('src/client/styles/dark.css', 'utf8')
  const publicVisualTokens = [
    '--atlas-ink',
    '--atlas-muted',
    '--atlas-subtle',
    '--atlas-surface',
    '--atlas-surface-alt',
    '--atlas-border',
    '--atlas-grid',
    '--atlas-band',
    '--atlas-accent',
    '--atlas-accent-soft',
    '--atlas-ok',
    '--atlas-warn',
    '--atlas-danger',
    '--atlas-series-1',
    '--atlas-series-2',
    '--atlas-series-3',
    '--atlas-series-4',
    '--atlas-series-5',
    '--atlas-series-6',
  ]
  for (const token of publicVisualTokens) {
    assert.ok(atlasCss.includes(`${token}:`), `atlas.css 必须保留公开变量 ${token}`)
    assert.ok(darkCss.includes(`${token}:`), `dark.css 必须保留公开变量 ${token}`)
  }
  const darkBlocks = (darkCss.replace(/\/\*[\s\S]*?\*\//g, '').match(/\{/g) ?? []).length
  assert.ok(darkBlocks <= 10, `dark.css 应聚焦于 Token 重赋值，当前规则块数过多：${darkBlocks}`)
})
