import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import type { MapLayout, MapListing, MapSnapshot, ViewLayout } from '../../src/shared/map-types.ts'
import type { OfflineMapData } from '../../src/client/export-html.ts'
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

function updatedLayout(snapshot: MapSnapshot, view: ViewLayout): MapLayout {
  return {
    schemaVersion: 2,
    mapId: snapshot.map.id,
    views: [...(snapshot.layout?.views ?? []).filter(v => v.viewId !== view.viewId), view],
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

function layoutController(t: TestContext, initial: MapSnapshot) {
  const { stubWindow, restore } = installBeforeUnloadStub()
  const store = createStoreHarness(initial.map.id)
  const commits: ViewLayout[] = []
  let saved = initial
  const host: ReadingHost = {
    list: async () => ({ maps: [{ id: saved.map.id, title: saved.map.title }], diagnostics: [] }),
    read: async () => saved,
    commitEdit: async ({ edit }) => {
      assert.equal(edit.kind, 'layout')
      assert.equal(edit.viewId, 'root')
      commits.push(structuredClone(edit.layout))
      saved = { ...saved, layout: updatedLayout(saved, edit.layout), fingerprint: `saved-${commits.length}` }
      return { snapshot: saved, committedFingerprint: saved.fingerprint, noChange: false }
    },
  }
  const controller = new ReadingController({
    sessionId: `s-${initial.map.id}`, host, actions: store.actions,
    callbacks: { onLibrary: () => {} }, initialStore: store.getStore(),
  })
  t.after(() => {
    controller.dispose()
    disposeEditSessions()
    restore()
  })
  return { controller, commits, stubWindow }
}

test('ReadingController: AI 失效布局按实高派生，离线 HTML 保留实测组框且不产生编辑或写入', async t => {
  const snapshot = createTestSnapshot('map-derived')
  snapshot.map.views[0].groups = [
    { id: 'g1', title: '第一组', number: '1', category: 'blue' },
    { id: 'g2', title: '第二组', number: '2', category: 'sage' },
  ]
  snapshot.map.views[0].occurrences = [{ nodeId: 'a', groupId: 'g1' }, { nodeId: 'b', groupId: 'g2' }]
  const pinned = { nodeId: 'a', x: -90, y: 150, width: 236, manual: true }
  snapshot.layout!.views = [{ viewId: 'root', mode: 'vertical', nodes: [pinned], groups: [] }]
  const original = structuredClone(snapshot.layout)
  const { controller, commits, stubWindow } = layoutController(t, snapshot)
  await controller.load()
  const initial = controller.getSnapshot()
  controller.setMeasuredHeights({ 'root/a': 375, 'root/b': 240 }, initial.contentSignature)
  const measured = controller.getSnapshot()
  const root = measured.layout!.views[0]
  assert.deepEqual(root.nodes[0], pinned)
  assert.ok(root.groups[0].height > initial.layout!.views[0].groups[0].height)
  assert.ok(root.groups[1].y >= pinned.y + 375 + 48)
  assert.equal(measured.editorDirty, false)
  assert.deepEqual(measured.editor?.working.layout, original)
  assert.equal(controller.travelHistory(false), false)

  // 截取下载的 HTML 数据，避免只验证屏幕布局而遗漏导出时使用了默认卡高。
  let download: Blob | undefined
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    download = blob
    return 'blob:atlas-export'
  })
  const link = { click: t.mock.fn() }
  for (const [key, value] of Object.entries({
    document: { createElement: () => link },
    __OFFLINE_VIEWER__: '',
  })) {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (originalDescriptor) Object.defineProperty(globalThis, key, originalDescriptor)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  await controller.exportOfflineMap('root')
  assert.equal(link.click.mock.callCount(), 1)
  assert.ok(download)
  const data = /<script id="atlas-data" type="application\/json">([\s\S]*?)<\/script>/.exec(await download.text())
  assert.ok(data)
  const exported: OfflineMapData = JSON.parse(data[1])
  assert.deepEqual(exported.layout, measured.layout)
  assert.equal(controller.hasUnsavedChanges(), false)
  assert.equal(stubWindow.listenerCount(), 0)
  assert.deepEqual(commits, [])
})

test('ReadingController: 固定、整理、取消本视图全部固定逐次通过 EditSession 保存且各可一步撤销', async t => {
  const snapshot = createTestSnapshot('map-pin')
  snapshot.map.views[0].groups = [{ id: 'g1', title: '组一', number: '1', category: 'blue' }]
  snapshot.map.views[0].occurrences = [{ nodeId: 'a', groupId: 'g1' }, { nodeId: 'b', groupId: 'g1' }]
  const [root, child] = snapshot.layout!.views
  root.mode = 'grid'
  root.nodes[1].x = 1500
  child.nodes = [{ ...root.nodes[0], manual: true }]
  const original = structuredClone(root)
  const other = structuredClone(child)
  const { controller, commits } = layoutController(t, snapshot)
  await controller.load()
  controller.setMeasuredHeights({ 'root/a': 310 }, controller.getSnapshot().contentSignature)
  const save = async (action: () => void) => {
    const before = commits.length
    action()
    await controller.saveLayoutNow()
    const state = controller.getSnapshot()
    assert.equal(commits.length, before + 1)
    assert.equal(state.editorStatus, 'clean')
    assert.equal(controller.hasUnsavedChanges(), false)
    assert.deepEqual(state.editor?.baseline.layout?.views.find(v => v.viewId === 'child'), other)
    assert.deepEqual(state.layout?.views.find(v => v.viewId === 'root'), commits.at(-1))
    return commits.at(-1)!
  }
  const undo = () => assert.equal(controller.travelHistory(false), true)
  const pinned = await save(() => controller.togglePinNode('a'))
  assert.deepEqual(pinned, { ...original, nodes: [{ ...original.nodes[0], manual: true }, original.nodes[1]] })
  // 拖动已手动固定的节点会更新坐标并保持 manual: true；拖动未固定节点则保持 manual: false
  const movedPinned = await save(() => {
    controller.startDrag()
    controller.moveNode('a', pinned.nodes[0].x + 25, pinned.nodes[0].y + 15)
  })
  controller.endDrag()
  assert.equal(movedPinned.nodes[0].x, pinned.nodes[0].x + 25)
  assert.equal(movedPinned.nodes[0].y, pinned.nodes[0].y + 15)
  assert.equal(movedPinned.nodes[0].manual, true)
  const organized = await save(controller.organizeLayout)
  assert.equal(organized.mode, 'vertical')
  assert.deepEqual(organized.nodes[0], movedPinned.nodes[0])
  assert.notEqual(organized.nodes[1].x, original.nodes[1].x)
  assert.ok(organized.groups[0].y + organized.groups[0].height >= movedPinned.nodes[0].y + 310)
  const allPinned = await save(() => controller.togglePinNode('b'))
  assert.ok(allPinned.nodes.every(n => n.manual))
  const free = await save(controller.unpinAllInView)
  assert.deepEqual(free, { ...allPinned, nodes: allPinned.nodes.map(n => ({ ...n, manual: false })) })
  for (const previous of [allPinned, organized, movedPinned, pinned, original])
    assert.deepEqual(await save(undo), previous)
  assert.equal(controller.travelHistory(false), false)
})

test('ReadingController: guard() 离开前刷落未提交的拖拽布局草稿，失败时拦停并支持重试落盘', async () => {
  const { restore } = installBeforeUnloadStub()
  let snapshot = createTestSnapshot('map-guard', 'fp-1')
  const commits: Array<{ viewId: string; x: number; y: number; manual: boolean }> = []
  let failNextCommit = false
  let seq = 0

  const host: ReadingHost = {
    list: async () => ({ maps: [{ id: snapshot.map.id, title: snapshot.map.title }], diagnostics: [] }),
    read: async () => snapshot,
    editStatus: async () => ({ state: 'absent', snapshot }),
    commitEdit: async req => {
      if (failNextCommit) {
        failNextCommit = false
        throw Object.assign(new Error('磁盘临时写入失败'), { code: 'storage_failure' })
      }
      if (req.edit.kind === 'layout') {
        const moved = req.edit.layout.nodes.find(n => n.nodeId === 'a')!
        commits.push({ viewId: req.edit.viewId, x: moved.x, y: moved.y, manual: moved.manual })
        const nextLayout = updatedLayout(snapshot, req.edit.layout)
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
    assert.deepEqual(commits[0], { viewId: 'root', x: 180, y: 220, manual: false })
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
    assert.deepEqual(commits.at(-1), { viewId: 'root', x: 260, y: 310, manual: false })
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
    editStatus: async () => ({ state: 'absent', snapshot }),
    commitEdit: async req => {
      if (req.edit.kind === 'layout') {
        const nextLayout = updatedLayout(snapshot, req.edit.layout)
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
        const nextLayout = updatedLayout(snapshot, req.edit.layout)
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
