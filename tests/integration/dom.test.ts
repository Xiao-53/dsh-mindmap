import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act, useSyncExternalStore, version, type ChangeEvent } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import type { ReferenceInsert } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { NoteBodyEditor } from '../../src/client/components/NodeEditor.tsx'
import type { EditSession } from '../../src/client/edit-session.ts'
import type { HostAdapter } from '../../src/client/host-adapter.ts'
import { useLibraryCatalog } from '../../src/client/hooks/useLibraryCatalog.ts'
import { registerCompletedMapNavigation } from '../../src/client/open-completed-map.ts'
import type { ReadingStoreActions } from '../../src/client/reading-controller.ts'
import type { ReadingStore } from '../../src/client/reading-state.ts'
import type { AtlasNavigation } from '../../src/client/register-sidebar.tsx'
import type { AtlasTheme } from '../../src/client/theme.ts'
import { emptyLibrary } from '../../src/shared/library.ts'
import type { MapSnapshot } from '../../src/shared/map-types.ts'
import { captureSelection } from '../../src/client/selection.ts'
import { reference } from '../support/reference.ts'
import { MemoryFiles } from '../support/files.ts'
import { readSnapshot } from '../../src/server/map-files.ts'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
const bootDom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
const bootOriginals = new Map<string, PropertyDescriptor | undefined>()
for (const [k, v] of [['window', bootDom.window], ['document', bootDom.window.document], ['Element', bootDom.window.Element], ['HTMLElement', bootDom.window.HTMLElement], ['Node', bootDom.window.Node]] as const) {
  bootOriginals.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
  Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
}
const { AtlasPane, ReadingPane, NodeEditor, loadRichNote, Icon, createOfflineHtml, NeighborPills, computeViewNeighbors, classifyEdgeFocus, MapScene, SaveStatus, MapLibrary } = await import(
  pathToFileURL(resolve('node_modules/.cache/dsh-mindmap/ui.mjs')).href
)
await import('react-dom/client')
for (const [k, orig] of bootOriginals) {
  if (orig) Object.defineProperty(globalThis, k, orig)
  else Reflect.deleteProperty(globalThis, k)
}
bootDom.window.close()
import { loadPrototype } from '../support/prototype.ts'
import { runInNewContext } from 'node:vm'

test('所有 14 个节点 SVG 与 v17 元素一致；离线导出不泄露工作区且转义脚本边界', async () => {
  const { html, snapshot } = await loadPrototype()
  const iconSource = html.slice(html.indexOf('const icons='), html.indexOf('function svgIcon'))
  const icons = runInNewContext(`${iconSource};icons`)
  for (const [name, markup] of Object.entries(icons)) {
    const actual = new JSDOM(renderToStaticMarkup(createElement(Icon, { name }))).window.document.querySelector('svg')!
    const expected = new JSDOM(`<svg>${markup}</svg>`).window.document.querySelector('svg')!
    assert.equal(actual.innerHTML, expected.innerHTML, name)
  }
  snapshot.map.title = '</title><script>bad()</script>'
  snapshot.notes.quantum = '</script><script>bad()</script>'
  const layoutBeforeExport = JSON.stringify(snapshot.layout)
  const exported = createOfflineHtml(snapshot, snapshot.layout, 'root', 'void 0;')
  assert.equal(JSON.stringify(snapshot.layout), layoutBeforeExport)
  const document = new JSDOM(exported).window.document
  assert.equal(document.querySelectorAll('script').length, 2)
  assert.equal(document.title, snapshot.map.title)
  const embedded = JSON.parse(document.querySelector('#atlas-data')!.textContent!)
  assert.equal(embedded.notes.quantum, snapshot.notes.quantum)
  assert.deepEqual(embedded.layout, JSON.parse(layoutBeforeExport))
  assert.ok(!exported.includes('test-only'))
  assert.ok(!exported.includes('src="http'))
})

test('生产路径 loadRichNote 与 NodeEditor 阻止原始 HTML、脚本、事件、危险协议及恶意 SVG 载荷', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://atlas.test' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [k, v] of [
    ['window', dom.window],
    ['document', dom.window.document],
    ['Element', dom.window.Element],
    ['HTMLElement', dom.window.HTMLElement],
    ['HTMLOListElement', dom.window.HTMLOListElement],
    ['Node', dom.window.Node],
    ['NodeFilter', dom.window.NodeFilter],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ] as const) {
    originals.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
  }

  const xssMarkdown = [
    '## 核心理解',
    '<script>alert(1)</script>',
    '',
    '<img src=x onerror=alert(1)>',
    '',
    '<svg onload="alert(1)"><script>alert(2)</script></svg>',
    '',
    '[坏链接](javascript:alert%281%29)',
    '',
    '[大小写坏链接](JaVaScRiPt:alert(1))',
    '',
    '[本地文档](../assets/doc.pdf)',
    '',
    '![本地图](../assets/a.png)',
    '',
    '![坏资源图](../assets/bad.svg)',
    '',
    '```dsh-svg id="evil-svg" title="恶意 SVG"',
    '<svg viewBox="0 0 100 100" onload="alert(1)">',
    '  <script>alert(3)</script>',
    '  <foreignObject><iframe src="https://evil.example"></iframe></foreignObject>',
    '  <rect x="0" y="0" width="10" height="10" onclick="alert(4)"/>',
    '</svg>',
    '```',
    '',
    'E = mc²',
  ].join('\n')

  const resources = {
    'a:../assets/a.png': 'data:image/png;base64,aGVsbG8=',
    'a:../assets/doc.pdf': 'data:application/pdf;base64,JVBERi0=',
    'a:../assets/bad.svg': 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
  }

  // 1) 直接验证生产 loadRichNote
  const richHost = dom.window.document.createElement('div')
  const loaded = loadRichNote(richHost, xssMarkdown, (href: string) => resources[`a:${href}` as keyof typeof resources])
  assert.equal(richHost.querySelectorAll('script, iframe, foreignObject, object, embed').length, 0)
  assert.equal(richHost.querySelectorAll('[onerror], [onload], [onclick]').length, 0)
  assert.equal(richHost.querySelectorAll('a[href^="javascript:"], a[href^="data:"]').length, 0)
  assert.equal(richHost.querySelectorAll('a').length, 0, '本地非网络链接不得生成可点击 <a>')
  assert.ok(richHost.textContent?.includes('<script>alert(1)</script>'), '原始脚本标签应按纯文本转义保留')
  assert.ok(richHost.textContent?.includes('本地文档'))
  assert.equal(richHost.querySelectorAll('img').length, 1, '仅白名单光栅图片可渲染为 <img>')
  assert.ok(richHost.querySelector('img')?.getAttribute('src')?.startsWith('data:image/png;base64,'))
  assert.equal(loaded.plots.length, 1)
  assert.ok(loaded.plots[0].token.error, '恶意 dsh-svg 必须被白名单净化器拒绝')
  assert.equal(loaded.plots[0].token.artifact, undefined)

  // 2) 验证真实 NodeEditor 挂载与 Portal 渲染（不含任何死代码路径）
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  const snapshot: any = {
    map: {
      schemaVersion: 1,
      id: 'map-xss',
      title: '安全测试',
      rootViewId: 'v1',
      nodes: [{ id: 'a', title: '节点 A', summary: '摘要', category: 'blue', icon: 'book', notePath: 'notes/a.md' }],
      views: [{ id: 'v1', title: '总览', groups: [], occurrences: [{ nodeId: 'a' }], relationIds: [] }],
      relations: [],
    },
    notes: { a: xssMarkdown },
    resources,
    files: [],
    workspaceKey: 'ws',
    fingerprint: 'fp',
    writable: true,
  }
  try {
    await act(async () => {
      root.render(createElement(NodeEditor, {
        node: snapshot.map.nodes[0],
        snapshot,
        editing: false,
        viewport: { current: undefined },
      }))
    })
    assert.equal(container.querySelectorAll('script, iframe, foreignObject, object, embed').length, 0)
    assert.equal(container.querySelectorAll('[onerror], [onload], [onclick]').length, 0)
    assert.equal(container.querySelectorAll('a[href^="javascript:"], a[href^="data:"]').length, 0)
    assert.equal(container.querySelectorAll('svg').length, 0, '被拒绝的恶意 SVG 不得进入 DOM')
    const invalidFig = container.querySelector('figure.note-plot.note-plot-invalid')
    assert.ok(invalidFig, '恶意 SVG 应安全降级为错误图块卡片')
    assert.ok(invalidFig.querySelector('code')?.textContent?.includes('<script>alert(3)</script>'))
    assert.ok(container.textContent?.includes('E = mc²'))
  } finally {
    await act(async () => root.unmount())
    for (const [k, orig] of originals) {
      if (orig) Object.defineProperty(globalThis, k, orig)
      else Reflect.deleteProperty(globalThis, k)
    }
    dom.window.close()
  }
})

test('生产 NodeEditor + NoteVisual 统一渲染 7 类数据图与多行 dsh-svg（语义 CSS 变量、ID 隔离与右键引用）', async () => {
  const dom = new JSDOM('<!doctype html><div id="root" class="dsh-atlas"></div>', { url: 'https://atlas.test' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [k, v] of [
    ['window', dom.window],
    ['document', dom.window.document],
    ['Element', dom.window.Element],
    ['HTMLElement', dom.window.HTMLElement],
    ['HTMLOListElement', dom.window.HTMLOListElement],
    ['Node', dom.window.Node],
    ['NodeFilter', dom.window.NodeFilter],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ] as const) {
    originals.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
  }

  const plotBlocks = [
    { version: 1, id: 'f1', kind: 'function', title: '二次函数', series: [{ expression: 'x^2' }] },
    { version: 1, id: 'b1', kind: 'bar', categories: ['甲', '乙'], series: [{ label: '数量', values: [3, 7] }] },
    { version: 1, id: 'l1', kind: 'line', categories: ['T1', 'T2'], series: [{ label: '延迟', values: [12, 8] }] },
    { version: 1, id: 'a1', kind: 'area', categories: ['Q1', 'Q2', 'Q3'], series: [{ label: '趋势', values: [2, 6, 4] }] },
    { version: 1, id: 's1', kind: 'scatter', xLabel: 'X', yLabel: 'Y', series: [{ label: '采样', points: [[1, 2], [3, 5]] }] },
    { version: 1, id: 'p1', kind: 'pie', title: '构成', items: [{ label: 'A', value: 40 }, { label: 'B', value: 60 }] },
    { version: 1, id: 'd1', kind: 'donut', title: '结构占比', unit: '%', items: [{ label: '核心', value: 75 }, { label: '辅助', value: 25 }] },
  ]
  const svgBlock1 = [
    '```dsh-svg id="pipe-1" title="流水线一"',
    '<svg viewBox="0 0 320 90">',
    '  <defs>',
    '    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">',
    '      <path d="M0 1 L10 5 L0 9 Z" fill="var(--atlas-subtle)"/>',
    '    </marker>',
    '  </defs>',
    '',
    '  <rect x="10" y="20" width="90" height="40" rx="6" fill="var(--atlas-accent-soft)" stroke="var(--atlas-accent)"/>',
    '  <line x1="100" y1="40" x2="170" y2="40" stroke="var(--atlas-ink)" marker-end="url(#arrow)"/>',
    '  <text x="55" y="44" text-anchor="middle" fill="var(--atlas-ink)">输入</text>',
    '</svg>',
    '```',
  ].join('\n')
  const svgBlock2 = [
    '```dsh-svg id="pipe-2" title="流水线二"',
    '<svg viewBox="0 0 320 90">',
    '  <defs>',
    '    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">',
    '      <path d="M0 1 L10 5 L0 9 Z" fill="var(--atlas-ok)"/>',
    '    </marker>',
    '  </defs>',
    '',
    '  <line x1="10" y1="40" x2="120" y2="40" stroke="var(--atlas-ok)" marker-end="url(#arrow)"/>',
    '</svg>',
    '```',
  ].join('\n')

  const markdown = [
    ...plotBlocks.map(block => '```dsh-plot\n' + JSON.stringify(block) + '\n```'),
    svgBlock1,
    svgBlock2,
  ].join('\n\n')

  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  const referenced: any[] = []
  const snapshot: any = {
    map: {
      schemaVersion: 1,
      id: 'map-vis',
      title: '视觉测试',
      rootViewId: 'v1',
      nodes: [{ id: 'n1', title: '视觉节点', summary: '摘要', category: 'blue', icon: 'book', notePath: 'notes/n1.md' }],
      views: [{ id: 'v1', title: '总览', groups: [], occurrences: [{ nodeId: 'n1' }], relationIds: [] }],
      relations: [],
    },
    notes: { n1: markdown },
    resources: {},
    files: [],
    workspaceKey: 'ws',
    fingerprint: 'fp',
    writable: true,
  }
  try {
    await act(async () => {
      root.render(createElement(NodeEditor, {
        node: snapshot.map.nodes[0],
        snapshot,
        editing: false,
        viewport: { current: undefined },
        onPlotReference: (artifact: any) => referenced.push(artifact),
      }))
    })

    assert.equal(container.querySelectorAll('figure.note-plot').length, plotBlocks.length + 2)
    assert.equal(container.querySelectorAll('figure.note-plot svg.note-plot-svg').length, plotBlocks.length + 2)
    assert.ok(container.querySelector('[data-note-plot="f1"] path')?.getAttribute('stroke')?.includes('var(--atlas-series-1)'))
    assert.ok(container.querySelector('[data-note-plot="b1"] path'))
    assert.ok(container.querySelector('[data-note-plot="l1"] path'))
    assert.ok(container.querySelector('[data-note-plot="a1"] linearGradient'))
    assert.ok(container.querySelector('[data-note-plot="s1"] circle'))
    assert.ok(container.querySelector('[data-note-plot="p1"] path'))
    assert.ok(container.querySelector('[data-note-plot="d1"]')?.textContent?.includes('75.0%'))

    // 验证两张同页 dsh-svg 内部同名 #arrow 互不冲突且 marker-end 精确指向自身前缀
    const fig1 = container.querySelector<HTMLElement>('[data-note-plot="pipe-1"]')!
    const fig2 = container.querySelector<HTMLElement>('[data-note-plot="pipe-2"]')!
    assert.equal(fig1.dataset.visualKind, 'svg')
    assert.equal(fig2.dataset.visualKind, 'svg')
    const id1 = fig1.querySelector('marker')!.getAttribute('id')!
    const id2 = fig2.querySelector('marker')!.getAttribute('id')!
    assert.ok(id1.startsWith('dshv-') && id1.endsWith('-arrow'))
    assert.ok(id2.startsWith('dshv-') && id2.endsWith('-arrow'))
    assert.notEqual(id1, id2, '同页多张 SVG 内部 ID 必须带独立命名空间前缀')
    assert.equal(fig1.querySelector('line')!.getAttribute('marker-end'), `url(#${id1})`)
    assert.equal(fig2.querySelector('line')!.getAttribute('marker-end'), `url(#${id2})`)

    // 验证 dsh-svg 右键引用走统一 SafeThemedSvgArtifact seam
    await act(async () => {
      fig1.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    })
    const refBtn = fig1.querySelector<HTMLButtonElement>('.note-plot-menu button')
    assert.ok(refBtn)
    await act(async () => { refBtn.click() })
    assert.equal(referenced.length, 1)
    assert.equal(referenced[0].id, 'pipe-1')
    assert.equal(referenced[0].kind, 'svg')
    assert.equal(referenced[0].title, '流水线一')
    assert.ok(referenced[0].plainText.includes('输入'))
  } finally {
    await act(async () => root.unmount())
    for (const [k, orig] of originals) {
      if (orig) Object.defineProperty(globalThis, k, orig)
      else Reflect.deleteProperty(globalThis, k)
    }
    dom.window.close()
  }
})
test('空选区不会沿用历史目标，选区限制在详情内，公式字符与上下文完整', () => {
  const dom = new JSDOM(
    '<div id="note">公式：<b>E = mc²</b>。条件</div><div id="other">无关</div>',
  )
  const doc = dom.window.document
  const box = doc.querySelector<HTMLElement>('#note')!
  const selection = dom.window.getSelection()!
  const range = doc.createRange()
  range.selectNodeContents(box.querySelector('b')!)
  selection.addRange(range)
  const chosen = captureSelection(box, selection)
  assert.equal(chosen?.text, 'E = mc²')
  assert.equal(chosen?.before, '公式：')
  assert.equal(chosen?.after, '。条件')
  selection.removeAllRanges()
  assert.equal(captureSelection(box, selection), undefined)
  range.selectNodeContents(doc.querySelector('#other')!)
  selection.addRange(range)
  assert.equal(captureSelection(box, selection), undefined)
  dom.window.close()
})

function onlineProps(getSessionWorkspaceKey: () => string, theme: AtlasTheme = 'light') {
  return {
    useTheme: <T>(select: (s: { active: { colorScheme: AtlasTheme } }) => T) =>
      select({ active: { colorScheme: theme } }),
    getSessionWorkspaceKey,
    addReference: (_ref: ReferenceInsert, key: string) => key === getSessionWorkspaceKey(),
  }
}

function listing(workspaceKey: string, id = 'map-a', title = '知识地图') {
  return {
    maps: [{ id, title }],
    diagnostics: [],
    library: { workspaceKey, version: 'v1', data: emptyLibrary() },
  }
}

async function setupSidebar() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://atlas.test' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const name of [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'HTMLOListElement',
    'Node',
    'NodeFilter',
    'ResizeObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ])
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  class Observer {
    callback: (entries: unknown[]) => void
    constructor(callback: (entries: unknown[]) => void) {
      this.callback = callback
    }
    observe() {
      this.callback([{ contentRect: { width: 480, height: 600 } }])
    }
    disconnect() {}
  }
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLOListElement: dom.window.HTMLOListElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    ResizeObserver: Observer,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(replacements))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: true }),
  })
  Object.defineProperty(
    dom.window.HTMLElement.prototype,
    'getBoundingClientRect',
    {
      value: () => ({
        width: 236,
        height: 100,
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: 100,
        right: 236,
      }),
    },
  )
  for (const name of ['setPointerCapture','releasePointerCapture'])
    Object.defineProperty(dom.window.HTMLElement.prototype, name, { value: () => {} })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'hasPointerCapture', { value: () => true })
  let state: ReadingStore = { maps: {}, pending: {} }
  const listeners = new Set<() => void>()
  const update = (next: ReadingStore) => {
    state = next
    listeners.forEach((fn) => fn())
  }
  const actions: ReadingStoreActions = {
    selectMap: id => update({ ...state, selectedMapId: id }),
    setReading: (key, reading) =>
      update({ ...state, maps: { ...state.maps, [key]: reading } }),
    setPending: (key, pending) =>
      update({ ...state, pending: { ...state.pending, [key]: pending } }),
    setCamera: (key, seed, viewId, camera) => {
      const reading = state.maps[key] ?? seed
      actions.setReading(key, {
        ...reading,
        cameras: { ...reading.cameras, [viewId]: camera },
      })
    },
  }
  const useStore = <T>(selector: (value: ReadingStore) => T) =>
    selector(useSyncExternalStore(fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }, () => state))
  const tab = {
    visible: true,
    navigation: { revision: 0, params: undefined as AtlasNavigation | undefined },
    actions: { close: () => {} },
  }
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  const cleanup = async () => {
    try {
      await act(async () => root.unmount())
      assert.equal(container.childElementCount, 0)
      assert.equal(listeners.size, 0)
    } finally {
      for (const [key, original] of originals) {
        if (original) Object.defineProperty(globalThis, key, original)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    }
  }
  return { dom, container, root, tab, actions, useStore, getState: () => state, cleanup }
}

test('React 19 侧栏挂载、加载、搜索、笔记与引用操作，卸载释放监听', async () => {
  assert.match(version, /^19\./)
  let snapshot = await readSnapshot(new MemoryFiles(), 'map-a')
  const { dom, container, root, tab, actions, useStore, getState, cleanup } = await setupSidebar()
  let watching = 0
  const saves: any[] = []
  const host = {
    list: async () => listing(snapshot.workspaceKey),
    read: async () => snapshot,
    commitEdit: async (req: any) => {
      if (req.edit.kind === 'layout') {
        const nextLayout = {
          schemaVersion: 2 as const,
          mapId: snapshot.map.id,
          views: [...(snapshot.layout?.views ?? []).filter((v: any) => v.viewId !== req.edit.viewId), req.edit.layout],
        }
        saves.push({ layout: nextLayout, manual: req.edit.layout.nodes.some((n: any) => n.manual) })
        snapshot = { ...snapshot, layout: nextLayout, fingerprint: 'saved-' + saves.length }
      }
      return { snapshot, committedFingerprint: snapshot.fingerprint, noChange: false }
    },
    watch: () => {
      watching++
      return () => { watching-- }
    },
  }
  const references: ReferenceInsert[] = []
  const render = () => root.render(createElement(AtlasPane, {
    host, sessionId: 's1', actions, useStore, useTabInfo: () => ({ tab }),
    ...onlineProps(() => snapshot.workspaceKey),
    addReference: (ref: ReferenceInsert, workspaceKey: string) => {
      if (workspaceKey !== snapshot.workspaceKey) return false
      references.push(ref)
      return true
    },
  }))
  try {
    await act(async () => render())
    assert.equal(container.querySelectorAll('.map-scene').length, 0)
    assert.ok(container.textContent?.includes('思维导图'))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.library-map button')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    assert.ok(container.querySelector('.library-map.is-selected'))
    assert.equal(container.querySelectorAll('.map-scene').length, 0)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.library-map button')!.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(container.querySelectorAll('.map-scene').length, 1)
    assert.equal(
      container.querySelectorAll('.node:not([data-measure-node])').length,
      2,
    )
    assert.ok(container.textContent?.includes('总览'))
    assert.ok(container.querySelector('.edges.edges-base'))
    assert.ok(container.querySelector('.edge-labels'))
    assert.equal(container.querySelector('.edges-focus'), null)
    const edgePaths = Array.from(container.querySelectorAll<SVGPathElement>('.edges path.edge'))
    assert.ok(edgePaths.length >= 2)
    for (const edgePath of edgePaths) {
      const d = edgePath.getAttribute('d') ?? ''
      assert.match(d, /^M-?\d.* [CL]/)
      assert.ok(!d.includes('NaN'))
    }
    assert.equal(container.querySelectorAll('.edges path.edge-arrow').length, edgePaths.length)
    const draggable = container.querySelector<HTMLElement>('[data-node="a"]')!
    const leaf = container.querySelector('[data-node="b"]')!
    const parseX = (el: HTMLElement) => Number.parseFloat(/translate\((-?\d+(?:\.\d+)?)px/.exec(el.style.transform)?.[1] ?? el.style.left)
    const beforeX = parseX(draggable)
    await act(async () => {
      draggable.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles:true, button:0, clientX:100, clientY:100 }))
      draggable.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles:true, clientX:140, clientY:120 }))
    })
    await act(async () => {
      draggable.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles:true, clientX:140, clientY:120 }))
      draggable.click()
      draggable.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(parseX(draggable), beforeX+40)
    assert.equal(container.querySelector('.inspector'), null)
    const readingState = () => Object.values(getState().maps)[0]
    assert.notEqual(readingState()?.viewId, 'child')
    await act(async () => {
      leaf.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles:true, clientX:120,clientY:120 }))
    })
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(b => b.textContent?.includes('添加到正文'))!.click()
    })
    assert.equal(JSON.parse(references.at(-1)!.ref).kind, 'node')
    assert.equal(JSON.parse(references.at(-1)!.ref).nodeId, 'b')
    assert.equal(saves.at(-1).manual, false)
    const savedNodeA = saves.at(-1).layout.views.find((v:any) => v.viewId === 'root').nodes.find((n:any) => n.nodeId === 'a')
    assert.equal(savedNodeA.x, beforeX + 40)
    assert.equal(savedNodeA.manual, false)
    await act(async () => {
      leaf.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: 'F10',
          shiftKey: true,
          bubbles: true,
        }),
      )
    })
    assert.ok(container.querySelector('[aria-label="节点操作"]'))
    await act(async () => {
      container
        .querySelector('[aria-label="节点操作"]')!
        .dispatchEvent(
          new dom.window.KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
          }),
        )
    })
    assert.equal(container.querySelector('[aria-label="节点操作"]'), null)
    assert.equal(dom.window.document.activeElement, leaf)
    await act(async () => {
      container.querySelector('.reading-pane')!.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }),
      )
    })
    assert.equal(parseX(draggable), beforeX)
    await act(async () => {
      container.querySelector('.reading-pane')!.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'Z', metaKey: true, shiftKey: true, bubbles: true }),
      )
    })
    assert.equal(parseX(draggable), beforeX + 40)
    await act(async () => {
      leaf.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    assert.ok(container.querySelector('.inspector'))
    assert.ok(container.textContent?.includes('复制内容'))
    assert.ok(container.querySelector('[data-neighbor-node="a"][data-neighbor-role="prerequisites"]'))
    assert.ok(container.querySelector('[data-relation="ab"][data-focus="in"]'))
    assert.ok(container.querySelector('[data-relation="ba"][data-focus="supplement"]'))
    assert.ok(container.querySelector('.edges-focus [data-relation="ab"][data-focus="in"]'))
    assert.equal(container.querySelector('.edges-base [data-focus="in"]'), null)
    const cameraBeforeNeighbor = { ...readingState().cameras.root }
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-neighbor-node="a"]')!.click() })
    assert.equal(readingState().viewId, 'root') // a 有 childViewId，胶囊不下钻。
    assert.equal(readingState().selectedNodeId, 'a')
    assert.notDeepEqual(readingState().cameras.root, cameraBeforeNeighbor)
    assert.ok(container.querySelector('[data-neighbor-node="b"][data-neighbor-role="dependents"]'))
    assert.ok(container.querySelector('[data-relation="ab"][data-focus="out"]'))
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-neighbor-node="b"]')!.click() })
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="关闭笔记"]')!.click() })
    assert.equal(container.querySelector('.inspector'), null)
    assert.equal(readingState().selectedNodeId, 'b')
    assert.equal(readingState().detailHidden, true)
    assert.ok(container.querySelector('[data-relation="ab"][data-focus="in"]'))
    await act(async () => { leaf.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    assert.ok(container.querySelector('.inspector'))
    const escape = () => container.querySelector('.reading-pane')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await act(async () => { escape() })
    assert.equal(readingState().detailHidden, true)
    await act(async () => { escape() })
    assert.equal(readingState().selectedNodeId, undefined)
    assert.equal(container.querySelector('[data-focus]'), null)
    assert.equal(container.querySelector('.edges-focus'), null)
    await act(async () => { leaf.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    const canvas = container.querySelector('.map-wrap')!
    await act(async () => {
      canvas.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
      canvas.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 35, clientY: 10 }))
      canvas.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 35, clientY: 10 }))
    })
    assert.equal(readingState().selectedNodeId, 'b')
    await act(async () => {
      canvas.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
      canvas.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 10, clientY: 10 }))
    })
    assert.equal(readingState().selectedNodeId, undefined)
    await act(async () => { leaf.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })

    await act(async () => {
      draggable.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }))
      draggable.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 115, clientY: 100 }))
    })
    await act(async () => {
      tab.navigation = { revision: 1, params: { mapId: 'map-b', workspaceKey: snapshot.workspaceKey, autoOpen: true } }
      render()
    })
    assert.ok(container.textContent?.includes('AI 已完成导图更新'))
    assert.ok(container.textContent?.includes('查看更新'))
    assert.equal(getState().selectedMapId, 'map-a')
    assert.ok(container.querySelector('.inspector'))
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('.status-region button')).find(b => b.textContent === '忽略')?.click()
      draggable.dispatchEvent(new dom.window.MouseEvent('pointercancel', { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector('[aria-label="关闭笔记"]')!
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    assert.equal(container.querySelector('.inspector'), null)
    await act(async () => {
      container
        .querySelector('[aria-label="搜索当前地图"]')!
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    assert.ok(container.querySelector('[role="dialog"]'))
    assert.equal(
      dom.window.document.activeElement?.getAttribute('aria-label'),
      '搜索标题、摘要和正文',
    )
    await act(async () => {
      container
        .querySelector('[aria-label="关闭搜索"]')!
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    assert.equal(container.querySelector('[role="dialog"]'), null)
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '全部导图')!.click()
    })
    assert.ok(container.querySelector('.library-page'))
    assert.equal(container.querySelector('.map-scene'), null)
    // 引用导航携带 mapId 时直接进入原图，普通打开仍停留在目录。
    await act(async () => {
      tab.navigation = { revision: 2, params: { mapId: 'map-a' } }
      render()
    })
    assert.ok(container.querySelector('.map-scene'))
    const subgraphNode = container.querySelector<HTMLElement>('[data-node="a"]')!
    const leafNode = container.querySelector<HTMLElement>('[data-node="b"]')!
    await act(async () => { leafNode.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    assert.ok(container.querySelector('.inspector'))
    const cameraBeforeSubgraphClick = { ...readingState().cameras.root }
    await act(async () => { subgraphNode.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    assert.equal(readingState().viewId, 'root')
    assert.equal(readingState().selectedNodeId, 'a')
    assert.equal(readingState().detailHidden, false)
    assert.ok(container.querySelector('.inspector'))
    assert.ok(container.querySelector('.inspector-drill-btn'))
    assert.notDeepEqual(readingState().cameras.root, cameraBeforeSubgraphClick)
    assert.ok(container.querySelector('.edges-focus [data-relation="ab"][data-focus="out"]'))
    await act(async () => {
      container.querySelector('.reading-pane')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(readingState().detailHidden, true)
    await act(async () => {
      container.querySelector('.reading-pane')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(readingState().selectedNodeId, undefined)
    await act(async () => {
      subgraphNode.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    })
    assert.equal(readingState().viewId, 'root')
    assert.equal(readingState().selectedNodeId, 'a')
    assert.equal(readingState().detailHidden, false)
    await act(async () => {
      subgraphNode.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(readingState().viewId, 'child')
    assert.equal(watching, 1)
  } finally {
    await cleanup()
  }
  assert.equal(watching, 0)
})

function stubBodyEditor(onSession?: (session: EditSession) => void) {
  const Editor: NoteBodyEditor = ({ session, markdown, onMarkdown }) => {
    onSession?.(session)
    return createElement('textarea', {
      'aria-label': '正文编辑',
      value: markdown,
      onChange: (e: ChangeEvent<HTMLTextAreaElement>) => onMarkdown(e.currentTarget.value, [], false, false),
    })
  }
  Editor.Field = ({ ariaLabel, value, onChange }) =>
    createElement('input', {
      'aria-label': ariaLabel,
      value,
      onChange: e => onChange(e.currentTarget.value, false),
    })
  return Editor
}

const workspaceChanged = '会话工作目录已变更，请刷新切换至当前工作目录'
const updateA = { mapId: 'map-a', workspaceKey: 'workspace-a', autoOpen: true }
const updateOther = { ...updateA, mapId: 'map-b' }

async function mountAtlas(t: TestContext) {
  const snapshot = await readSnapshot(new MemoryFiles(), 'map-a')
  const { dom, container, root, actions, useStore, tab, getState, cleanup } = await setupSidebar()
  const live = { workspaceKey: snapshot.workspaceKey, theme: 'light' as AtlasTheme }
  const reads: [string, string | undefined][] = []
  const lists: string[] = []
  const watches = new Map<string, () => void>()
  const watch = (name: string, changed: () => void) => {
    assert.ok(!watches.has(name), '同一目录不应重复监听')
    watches.set(name, changed)
    return () => { watches.delete(name) }
  }
  t.after(async () => {
    await cleanup()
    assert.equal(watches.size, 0)
  })
  const requireWorkspace = (key?: string) => {
    if (key !== live.workspaceKey) throw Object.assign(new Error(workspaceChanged), { code: 'workspace_changed' })
  }
  const host = {
    list: async () => {
      const key = live.workspaceKey
      lists.push(key)
      const result = listing(key, 'map-a', key + ' 主图')
      result.maps.push({ id: 'map-b', title: key + ' 副图' })
      return result
    },
    read: async (id, _signal, expected) => {
      reads.push([id, expected])
      requireWorkspace(expected)
      return { ...snapshot, workspaceKey: live.workspaceKey, map: { ...snapshot.map, id } }
    },
    watch: (map, changed) => watch('map/' + map.workspaceKey, changed),
    watchLibrary: (list, changed) => watch('library/' + list.library!.workspaceKey, changed),
    commitEdit: async request => {
      requireWorkspace(request.expectedWorkspaceKey)
      throw new Error('未收到保存回执')
    },
  } satisfies Partial<HostAdapter>
  let editor: EditSession
  const bodyEditor = stubBodyEditor(session => { editor = session })
  const render = async (params?: AtlasNavigation) => {
    if (params) tab.navigation = { revision: tab.navigation.revision + 1, params }
    await act(async () => {
      root.render(createElement(AtlasPane, {
        host, actions, useStore, bodyEditor, sessionId: t.name, useTabInfo: () => ({ tab }),
        ...onlineProps(() => live.workspaceKey, live.theme),
      }))
    })
  }
  const button = (label: string) => Array.from(container.querySelectorAll('button'))
    .find(b => b.textContent === label || b.getAttribute('aria-label') === label)
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, label)
    await act(async () => target.click())
  }
  const editTitle = async () => {
    await act(async () => container.querySelector<HTMLElement>('[data-node="b"]')!.click())
    await click('编辑')
    const field = container.querySelector<HTMLInputElement>('input[aria-label="节点标题"]')!
    const setTitle = async (title: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(field, title)
        field.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
    }
    return { field, setTitle, editor }
  }
  await render()
  return { dom, container, live, reads, lists, watches, getState, render, button, click, editTitle }
}

test('018 跨目录加入节点引用保留快照，返回原目录后只在手动重试时插入', async t => {
  const { dom, container, live, getState, render, click, button } = await mountAtlas(t)
  await render(updateA)
  const node = container.querySelector<HTMLElement>('[data-node="b"]')!
  await act(async () => node.click())
  live.workspaceKey = 'workspace-b'
  await act(async () => {
    node.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true }))
  })
  await act(async () => container.querySelector<HTMLButtonElement>('.node-menu [role="menuitem"]')!.click())
  const pending = () => Object.values(getState().pending)[0]
  assert.equal(pending()?.snapshot.workspaceKey, 'workspace-a')
  assert.equal(pending()?.snapshot.nodeId, 'b')
  assert.equal(pending()?.sessionId, t.name)
  assert.ok(container.querySelector('.notice')?.textContent?.includes('手动重试'))
  live.workspaceKey = 'workspace-a'
  await render()
  assert.ok(pending())
  await click('重试加入提问框')
  assert.equal(pending(), undefined)
  assert.equal(button('重试加入提问框'), undefined)
  assert.ok(container.querySelector('.notice')?.textContent?.includes('已加入输入框'))
})

test('018 编辑中仅提示更新，查看时重新核对工作目录并保护未保存修改', async t => {
  const { container, live, reads, render, click, button, editTitle } = await mountAtlas(t)
  await render(updateA)
  const { field, setTitle } = await editTitle()
  await act(async () => field.focus())
  await render(updateOther)
  assert.ok(button('查看更新'))
  assert.equal(field.ownerDocument.activeElement, field)
  assert.equal(container.querySelector('.editor-exit-dialog'), null)
  live.workspaceKey = 'workspace-b'
  await click('查看更新')
  assert.ok(container.querySelector('.notice')?.textContent?.includes(workspaceChanged))
  assert.ok(button('查看更新'))
  live.workspaceKey = 'workspace-a'
  await setTitle('   ')
  await click('查看更新')
  assert.ok(container.querySelector('.editor-exit-dialog'))
  await click('保留并取消离开')
  assert.equal(field.value, '   ')
  assert.ok(button('查看更新'))
  assert.deepEqual(reads, [['map-a', 'workspace-a']])
  await click('查看更新')
  await click('放弃修改并继续')
  assert.equal(button('查看更新'), undefined)
  assert.deepEqual(reads.at(-1), ['map-b', 'workspace-a'])
})

test('018 撤销至原值但保存回执待核实时，自动导航仍只提示', async t => {
  const { dom, container, reads, render, button, click, editTitle } = await mountAtlas(t)
  await render(updateA)
  const { setTitle, editor } = await editTitle()
  await setTitle('等待回执')
  await click('完成')
  await act(async () => {
    container.querySelector('.reading-pane')!.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
    )
  })
  assert.equal(editor.dirty, false)
  assert.equal(editor.uncertain, true)
  await render(updateOther)
  assert.ok(button('查看更新'))
  assert.equal(container.querySelector('.editor-exit-dialog'), null)
  assert.deepEqual(reads, [['map-a', 'workspace-a']])
  await click('查看更新')
  await click('放弃修改并继续')
  assert.equal(editor.uncertain, false)
  assert.deepEqual(reads.at(-1), ['map-b', 'workspace-a'])
})

test('018 图库与回收站拦截跨目录导航，历史引用不误定位同 ID，核对引用期间仅提示更新', async t => {
  const { container, reads, live, getState, render, button, click } = await mountAtlas(t)
  const foreign = { ...updateA, workspaceKey: 'workspace-b' }
  const ref = { ...reference(), kind: 'node' as const }
  const foreignRef = { ...ref, workspaceKey: foreign.workspaceKey }
  const checkFallback = () => {
    const fallback = container.querySelector('.reference-fallback')!
    assert.equal(fallback.querySelector('blockquote')?.textContent, foreignRef.text)
    assert.match(fallback.textContent!, /引用来源与当前工作区不符.*保留原文快照/)
    assert.equal(container.querySelector('.inspector'), null)
  }
  for (const page of ['回收站', '返回全部导图']) {
    await render(foreign)
    assert.ok(button(page))
    await render({ reference: foreignRef })
    checkFallback()
    await click('关闭快照')
    live.workspaceKey = foreign.workspaceKey
    await render(foreign)
    assert.ok(container.querySelector('[role="alert"]')?.textContent?.includes(workspaceChanged))
    assert.ok(button(page))
    assert.equal(getState().selectedMapId, undefined)
    live.workspaceKey = ref.workspaceKey
    await click(page)
  }
  assert.deepEqual(reads, [])
  await render(updateA)
  await render({ reference: foreignRef })
  checkFallback()
  assert.deepEqual(reads, [['map-a', 'workspace-a']])
  await click('关闭快照')
  await render({ reference: ref })
  assert.ok(container.querySelector('.inspector[aria-label="甲 的笔记"]'))
  await render(updateOther)
  assert.ok(button('查看更新'))
  assert.deepEqual(reads, [['map-a', 'workspace-a'], ['map-a', 'workspace-a']])
  await click('查看更新')
  assert.deepEqual(reads.at(-1), ['map-b', 'workspace-a'])
  assert.equal(button('查看更新'), undefined)
})

test('018 图库与阅读页同步宿主主题，手动覆盖跨页生效，宿主再次切换后复位', async t => {
  const { container, live, render, click, button } = await mountAtlas(t)
  const check = (page: string, theme: AtlasTheme) => {
    assert.equal(container.querySelector('.dsh-atlas-shell')?.getAttribute('data-atlas-theme'), theme)
    assert.equal(container.querySelector(page)?.getAttribute('data-atlas-theme'), theme)
    assert.ok(button(theme === 'dark' ? '切换浅色模式' : '切换深色模式'))
  }
  check('.library-page', 'light')
  live.theme = 'dark'
  await render()
  check('.library-page', 'dark')
  await click('切换浅色模式')
  check('.library-page', 'light')
  await render(updateA)
  check('.reading-pane', 'light')
  live.theme = 'light'
  await render()
  check('.reading-pane', 'light')
  live.theme = 'dark'
  await render()
  check('.reading-pane', 'dark')
  await click('切换浅色模式')
  await click('全部导图')
  check('.library-page', 'light')
  live.theme = 'light'
  await render()
  live.theme = 'dark'
  await render()
  check('.library-page', 'dark')
})

test('018 工作树 A → B → A 同 ID 切库仅由手动刷新触发，取消保留编辑，确认释放旧上下文与历史', async t => {
  const { dom, container, live, reads, lists, watches, render, click, button, editTitle } = await mountAtlas(t)
  const active = (name: string) => {
    assert.deepEqual([...watches.keys()], [name])
    return watches.get(name)!
  }
  const background = async (notify: () => void) => {
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      notify()
    })
    await render({ ...updateA, workspaceKey: live.workspaceKey })
  }
  const back = async () => {
    await act(async () => {
      container.querySelector('.dsh-atlas-shell')!.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 3, bubbles: true }))
    })
  }
  const firstWatch = active('library/workspace-a')
  await click('回收站')
  await render(updateA)
  const mapWatch = active('map/workspace-a')
  const { field, setTitle, editor } = await editTitle()
  await setTitle('A 的未保存标题')
  await render(updateOther)
  assert.ok(button('查看更新'))
  live.workspaceKey = 'workspace-b'
  await background(mapWatch)
  assert.deepEqual(lists, ['workspace-a'])
  assert.deepEqual(reads, [['map-a', 'workspace-a']])
  assert.ok(button('查看更新'))
  await click('刷新地图')
  assert.ok(container.querySelector('.editor-exit-dialog')?.textContent?.includes(workspaceChanged))
  await click('保留并取消离开')
  assert.ok(field.isConnected)
  assert.equal(field.value, 'A 的未保存标题')
  assert.equal(editor.dirty, true)
  assert.equal(editor.isDetached, false)
  assert.equal(active('map/workspace-a'), mapWatch)
  assert.deepEqual(lists, ['workspace-a'])
  await click('刷新地图')
  await click('放弃并返回')
  assert.equal(editor.isDetached, true)
  assert.equal(editor.dirty, false)
  assert.deepEqual(reads.at(-1), ['map-a', 'workspace-a'])
  assert.ok(container.querySelector('.library-page')?.textContent?.includes('workspace-b 主图'))
  assert.equal(button('查看更新'), undefined)
  await back()
  assert.ok(button('回收站'), '返回操作不得重放 A 的回收站历史')
  const libraryB = active('library/workspace-b')
  live.workspaceKey = 'workspace-a'
  await background(libraryB)
  assert.ok(container.querySelector('.library-page')?.textContent?.includes('workspace-b 主图'))
  assert.equal(active('library/workspace-b'), libraryB)
  assert.deepEqual(lists, ['workspace-a', 'workspace-b'])
  await click('重新载入')
  assert.deepEqual(lists, ['workspace-a', 'workspace-b', 'workspace-a'])
  assert.ok(container.querySelector('.library-page')?.textContent?.includes('workspace-a 主图'))
  const newWatch = active('library/workspace-a')
  assert.notEqual(newWatch, firstWatch)
  await act(async () => newWatch())
  assert.equal(lists.length, 4)
  await render(updateA)
  assert.notEqual(active('map/workspace-a'), mapWatch)
  assert.equal(button('查看更新'), undefined)
  assert.ok(!container.textContent?.includes('A 的未保存标题'))
  const reopened = await editTitle()
  assert.notEqual(reopened.editor, editor)
  assert.equal(reopened.field.value, '乙')
})

test('018 completedMap 只刷新当前图库，后台工具完成不代替手动切库', async t => {
  // UI 包内有独立的事件订阅集合，直接挂载源码 Hook 与工具监听以共享同一个集合。
  const { root, tab, container, cleanup } = await setupSidebar()
  t.after(cleanup)
  let workspace = 'workspace-a'
  const lists: string[] = []
  const host: Pick<HostAdapter, 'list'> = {
    list: async () => {
      lists.push(workspace)
      return listing(workspace)
    },
  }
  function Catalog() {
    const catalog = useLibraryCatalog({
      host: host as HostAdapter, tab, sessionId: 's1', selectMap: () => {}, getSessionWorkspaceKey: () => workspace,
    })
    return catalog.listing.library?.workspaceKey
  }
  let revision = 0
  let notify: () => void
  const subscribe = () => () => {}
  const binding = {
    sessionId: 's1',
    session: { projections: { faceOf: () => ({ getSnapshot: () => workspace }) } },
    eventSource: {
      subscribe: (fn: () => void) => { notify = fn; return () => {} },
      getSnapshot: () => ({
        revision,
        change: { kind: 'append', entries: [
          { type: 'event', event: { type: 'tool/call', data: { name: 'atlas_cleanup_create', callId: String(revision) } } },
          { type: 'event', event: { type: 'tool/result', data: {
            message: { toolCallId: String(revision), content: [{ type: 'text', text: '{"status":"success"}' }] },
          } } },
        ] },
      }),
    },
  }
  registerCompletedMapNavigation({
    effect: (init: () => () => void) => t.after(init()),
    sessions: { binding: () => binding, list: { subscribe } },
    sidebarRight: { mounted: { getSnapshot: () => 's1', subscribe } },
  } as unknown as Parameters<typeof registerCompletedMapNavigation>[0])
  const complete = async () => {
    await act(async () => { revision++; notify() })
  }
  await act(async () => root.render(createElement(Catalog)))
  await complete()
  assert.deepEqual(lists, ['workspace-a', 'workspace-a'])
  workspace = 'workspace-b'
  await complete()
  assert.equal(container.textContent, 'workspace-a')
  assert.equal(lists.length, 2)
})

test('管理页支持直接拖到目标导图下方、展开文件夹内不冒泡回根目录、文件夹排序不嵌套且搜索禁用拖拽', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of [
    ['window', dom.window],
    ['document', dom.window.document],
    ['Element', dom.window.Element],
    ['HTMLElement', dom.window.HTMLElement],
    ['Node', dom.window.Node],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ] as const) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const savedLibraries: any[] = []
  let libraryState = {
    version: 'v1',
    workspaceKey: 'ws-1',
    data: {
      schemaVersion: 1 as const,
      folders: [
        { id: 'f1', title: '文件夹一', parentId: null },
        { id: 'f2', title: '文件夹二', parentId: null },
      ],
      mapFolders: { m1: 'f1', m2: 'f1' },
    },
  }
  const host = {
    list: async () => ({
      maps: [
        { id: 'a', title: '根目录 A' },
        { id: 'b', title: '根目录 B' },
        { id: 'm1', title: '内部 1' },
        { id: 'm2', title: '内部 2' },
      ],
      diagnostics: [],
      library: libraryState,
    }),
    saveLibrary: async (data: any) => {
      savedLibraries.push(data)
      libraryState = { ...libraryState, version: `v${savedLibraries.length + 1}`, data }
      return libraryState
    },
    watch: () => () => {},
  }
  const listeners = new Set<() => void>()
  const state = { selectedMapId: undefined, maps: {}, pending: {} }
  const useStore = (selector: (v: any) => any) =>
    selector(useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => state))
  const tab: any = { visible: true, navigation: { revision: 0 }, actions: { close: () => {} } }
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  const makeTransfer = (payload?: string) => {
    const store = new Map<string, string>(payload ? [['application/x-dsh-atlas-library', payload]] : [])
    return {
      types: ['application/x-dsh-atlas-library'],
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: (k: string, v: string) => { store.set(k, v) },
      getData: (k: string) => store.get(k) ?? '',
    }
  }
  try {
    await act(async () => {
      root.render(createElement(AtlasPane, {
        host, sessionId: 's1',
        actions: { selectMap: () => {}, setReading: () => {}, setPending: () => {}, setCamera: () => {} },
        useStore, useTabInfo: () => ({ tab }),
        ...onlineProps(() => libraryState.workspaceKey),
      }))
    })
    const rowByTitle = (title: string) =>
      Array.from(container.querySelectorAll<HTMLLIElement>('.library-map')).find(li => li.textContent?.includes(title))!
    const folderLineByTitle = (title: string) =>
      Array.from(container.querySelectorAll<HTMLElement>('.library-entry-line')).find(el => el.textContent?.includes(title))!

    // 1. 直接把根目录 A 拖到已展开文件夹 f1 内 内部 1 下方（getBoundingClientRect 默认高 0 时默认落在下方）
    const dragA = rowByTitle('根目录 A')
    const targetM1 = rowByTitle('内部 1')
    const dt1 = makeTransfer()
    await act(async () => {
      const start = new dom.window.Event('dragstart', { bubbles: true, cancelable: true })
      Object.defineProperty(start, 'dataTransfer', { value: dt1 })
      dragA.dispatchEvent(start)
      const over = new dom.window.Event('dragover', { bubbles: true, cancelable: true })
      Object.defineProperty(over, 'dataTransfer', { value: dt1 })
      targetM1.dispatchEvent(over)
    })
    assert.ok(targetM1.querySelector('.library-entry-line')?.classList.contains('is-drop-after'))
    await act(async () => {
      const drop = new dom.window.Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(drop, 'dataTransfer', { value: dt1 })
      targetM1.dispatchEvent(drop)
    })
    assert.equal(savedLibraries.at(-1).mapFolders.a, 'f1')
    assert.deepEqual(savedLibraries.at(-1).folderMapOrders.f1, ['m1', 'a', 'm2'])

    // 2. 拖动文件夹 f2 到 f1 位置只调整顺序，不发生嵌套
    const lineF2 = folderLineByTitle('文件夹二')
    const lineF1 = folderLineByTitle('文件夹一')
    const dt2 = makeTransfer()
    await act(async () => {
      const start = new dom.window.Event('dragstart', { bubbles: true, cancelable: true })
      Object.defineProperty(start, 'dataTransfer', { value: dt2 })
      lineF2.dispatchEvent(start)
      const drop = new dom.window.Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(drop, 'dataTransfer', { value: dt2 })
      lineF1.dispatchEvent(drop)
    })
    assert.deepEqual(savedLibraries.at(-1).folders.map((f: any) => f.id), ['f2', 'f1'])
    assert.ok(savedLibraries.at(-1).folders.every((f: any) => f.parentId === null))

    // 3. 搜索期间禁用拖拽
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(search, '内部')
      search.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.equal(rowByTitle('内部 1').getAttribute('draggable'), 'false')
  } finally {
    await act(async () => root.unmount())
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})



test('关系胶囊按当前视图过滤、稳定去重，未选中恢复默认连线', async () => {
  const { sampleMap } = await import('../support/maps.ts')
  const map = sampleMap(), view = map.views[0]
  map.nodes.push({ id: 'outside', title: '外部', summary: '', category: 'blue', icon: 'book' })
  map.relations.push(
    { id: 'duplicate', fromNodeId: 'a', toNodeId: 'b', type: 'dependency' },
    { id: 'hidden', fromNodeId: 'b', toNodeId: 'a', type: 'dependency' },
    { id: 'external', fromNodeId: 'outside', toNodeId: 'b', type: 'dependency' },
  )
  view.relationIds.push('duplicate', 'external')
  const neighbors = computeViewNeighbors(map, view, 'b')
  assert.deepEqual(neighbors.prerequisites.map((n: any) => n.nodeId), ['a'])
  assert.deepEqual(neighbors.dependents, [])
  assert.deepEqual(neighbors.supplements.map((n: any) => n.nodeId), ['a'])
  const markup = renderToStaticMarkup(createElement(NeighborPills, { map, view, nodeId: 'b', onSelect: () => {} }))
  assert.ok(markup.includes('前置依赖'))
  assert.ok(!markup.includes('外部'))
  assert.equal(classifyEdgeFocus(map.relations[0]), 'default')
  assert.equal(classifyEdgeFocus(map.relations[0], 'outside'), 'dimmed')
  assert.equal(classifyEdgeFocus(map.relations[0], 'a'), 'out')
  assert.equal(classifyEdgeFocus(map.relations[0], 'b'), 'in')
  assert.equal(classifyEdgeFocus(map.relations[1], 'a'), 'supplement')
})

test('MapScene 四层渲染：常态仅底层连线与胶囊，单击选中才挂载 edges-focus 且胶囊联动', async () => {
  const { snapshot } = await loadPrototype()
  const view = snapshot.map.views.find(v => v.id === 'root')!
  const layout = snapshot.layout!.views.find(v => v.viewId === 'root')!
  const first = snapshot.map.relations.find(r => r.id === view.relationIds[0])!
  const map = { ...snapshot.map, relations: snapshot.map.relations.map(r => (r.id === first.id ? { ...r, label: '因果关系' } : r)) }
  const render = (selected?: string) =>
    new JSDOM(renderToStaticMarkup(createElement(MapScene, { map, view, layout, heights: {}, selected, onOpen() {}, onNote() {} }))).window.document
  const idle = render()
  assert.ok(idle.querySelector('.edges.edges-base'))
  assert.equal(idle.querySelector('.edges-focus'), null)
  const pill = idle.querySelector(`.edge-labels .edge-pill[data-relation="${first.id}"]`)!
  assert.equal(pill.getAttribute('title'), '因果关系')
  assert.ok(!pill.classList.contains('is-focused') && !pill.classList.contains('is-dimmed'))
  assert.match(pill.getAttribute('style') ?? '', /left:\s*-?\d/)
  assert.equal(idle.querySelectorAll('.edge-labels text, .edges text').length, 0)
  assert.ok(idle.querySelector('.atlas-ports'))

  const picked = render(first.fromNodeId)
  assert.ok(picked.querySelector('.edges.edges-focus'))
  assert.ok(picked.querySelector(`.edges-focus [data-relation="${first.id}"]`))
  assert.equal(picked.querySelector(`.edges-base [data-relation="${first.id}"]`), null)
  assert.ok(picked.querySelector(`.edge-pill[data-relation="${first.id}"].is-focused`))
})

test('014 MapScene 单击选中挂载高亮光晕、悬停不提层，水平短边胶囊输出内联 maxWidth', async () => {
  const { emptyMap } = await import('../support/maps.ts')
  const map = emptyMap()
  map.nodes = [
    { id: 'a', title: '节点甲', summary: '', category: 'blue', icon: 'book' },
    { id: 'b', title: '节点乙', summary: '', category: 'sage', icon: 'idea' },
  ]
  map.views[0].groups = [{ id: 'g1', title: '组一', number: '1', category: 'blue' }]
  map.views[0].occurrences = [
    { nodeId: 'a', groupId: 'g1' },
    { nodeId: 'b', groupId: 'g1' },
  ]
  map.relations = [{ id: 'ab', fromNodeId: 'a', toNodeId: 'b', type: 'dependency', label: '前置因果依赖关系' }]
  map.views[0].relationIds = ['ab']
  const viewLayout = {
    viewId: 'root',
    mode: 'vertical' as const,
    nodes: [
      { nodeId: 'a', x: 66, y: 110, width: 236, manual: false },
      { nodeId: 'b', x: 393, y: 110, width: 236, manual: false }, // 精确 91px 水平净空
    ],
    groups: [{ groupId: 'g1', x: 42, y: 48, width: 611, height: 178 }],
  }

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of [
    ['window', dom.window],
    ['document', dom.window.document],
    ['Element', dom.window.Element],
    ['HTMLElement', dom.window.HTMLElement],
    ['Node', dom.window.Node],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ] as const) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(MapScene, { map, view: map.views[0], layout: viewLayout, heights: {}, onOpen() {}, onNote() {} }))
    })
    // 常态及悬停绝不挂载 edges-focus 或 edge-focus-halo
    assert.equal(container.querySelector('.edges-focus'), null)
    assert.equal(container.querySelector('.edge-focus-halo'), null)
    const nodeA = container.querySelector<HTMLElement>('[data-node="a"]')!
    await act(async () => {
      nodeA.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
      nodeA.dispatchEvent(new dom.window.MouseEvent('mouseenter', { bubbles: false }))
    })
    assert.equal(container.querySelector('.edges-focus'), null)
    assert.equal(container.querySelector('.edge-focus-halo'), null)

    // 91px 水平短边胶囊渲染自适应内联 maxWidth（扣除右侧箭头与端口净空后 91 - 26 = 65px）
    const pill = container.querySelector<HTMLElement>('.edge-labels .edge-pill[data-relation="ab"]')!
    assert.equal(pill.style.maxWidth, '65px')

    // 单击选中节点后，.edges-focus 挂载 .edge-focus-halo 且位于主连线路径之前
    await act(async () => {
      root.render(
        createElement(MapScene, { map, view: map.views[0], layout: viewLayout, heights: {}, selected: 'a', onOpen() {}, onNote() {} }),
      )
    })
    const focusGroup = container.querySelector('.edges-focus [data-relation="ab"]')!
    const paths = Array.from(focusGroup.querySelectorAll('path'))
    assert.ok(paths[0]?.classList.contains('edge-focus-halo'))
    assert.ok(paths[1]?.classList.contains('edge'))
  } finally {
    await act(async () => root.unmount())
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})


test('整理画布保留拖动位置且可撤销，详情支持固定与取消固定，离线隐藏入口、只读禁用大头钉', async () => {
  const { emptyMap } = await import('../support/maps.ts')
  const map = emptyMap()
  map.id = 'tidy-map'
  map.nodes = [
    { id: 'a', title: '甲', summary: '', category: 'blue', icon: 'book' },
    { id: 'b', title: '乙', summary: '', category: 'sage', icon: 'idea' },
    { id: 'c', title: '丙', summary: '', category: 'gold', icon: 'spark' },
  ]
  map.views[0].groups = [{ id: 'g1', title: '组一', number: '1', category: 'blue' }]
  map.views[0].occurrences = [
    { nodeId: 'a', groupId: 'g1' },
    { nodeId: 'b', groupId: 'g1' },
    { nodeId: 'c', groupId: 'g1' },
  ]
  map.relations = [
    { id: 'ab', fromNodeId: 'a', toNodeId: 'b', type: 'dependency' },
    { id: 'bc', fromNodeId: 'b', toNodeId: 'c', type: 'dependency' },
  ]
  map.views[0].relationIds = ['ab', 'bc']
  // 将 b 放在组框外，便于区分整理前后的位置。
  let snapshot: MapSnapshot = {
    map,
    layout: {
      schemaVersion: 2 as const,
      mapId: map.id,
      views: [
        {
          viewId: 'root',
          mode: 'vertical' as const,
          nodes: [
            { nodeId: 'a', x: 66, y: 110, width: 236, manual: false },
            { nodeId: 'b', x: 1250, y: 110, width: 236, manual: false },
            { nodeId: 'c', x: 393, y: 110, width: 236, manual: false },
          ],
          groups: [{ groupId: 'g1', x: 42, y: 48, width: 938, height: 178 }],
        },
      ],
    },
    notes: { a: '', b: '', c: '' },
    resources: {},
    files: [],
    fingerprint: 'tidy-v1',
    workspaceKey: 'ws-tidy',
  }

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://atlas.test' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const name of ['window', 'document', 'Element', 'HTMLElement', 'Node', 'NodeFilter', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT']) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  }
  class Observer {
    callback: (entries: unknown[]) => void
    constructor(callback: (entries: unknown[]) => void) {
      this.callback = callback
    }
    observe() {
      this.callback([{ contentRect: { width: 1200, height: 800 } }])
    }
    disconnect() {}
  }
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    ResizeObserver: Observer,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: true }) })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    value: () => ({ width: 236, height: 100, x: 0, y: 0, top: 0, left: 0, bottom: 100, right: 236 }),
  })
  for (const name of ['setPointerCapture', 'releasePointerCapture']) {
    Object.defineProperty(dom.window.HTMLElement.prototype, name, { value: () => {} })
  }
  Object.defineProperty(dom.window.HTMLElement.prototype, 'hasPointerCapture', { value: () => true })

  let state: any = { maps: {}, pending: {}, selectedMapId: 'tidy-map' }
  const listeners = new Set<() => void>()
  const update = (next: any) => {
    state = next
    listeners.forEach(fn => fn())
  }
  const actions = {
    selectMap: (id: string) => update({ ...state, selectedMapId: id }),
    setReading: (key: string, reading: any) => update({ ...state, maps: { ...state.maps, [key]: reading } }),
    setPending: (key: string, pending: any) => update({ ...state, pending: { ...state.pending, [key]: pending } }),
    setCamera: (key: string, seed: any, viewId: string, camera: any) => {
      const reading = state.maps[key] ?? seed
      actions.setReading(key, { ...reading, cameras: { ...reading.cameras, [viewId]: camera } })
    },
  }
  let saveSeq = 0
  const host = {
    list: async () => listing(snapshot.workspaceKey, 'tidy-map', '局部整理图'),
    read: async () => snapshot,
    commitEdit: async ({ edit }: Parameters<NonNullable<HostAdapter['commitEdit']>>[0]) => {
      if (edit.kind === 'layout') {
        const nextLayout = {
          schemaVersion: 2 as const,
          mapId: snapshot.map.id,
          views: [...(snapshot.layout?.views ?? []).filter(v => v.viewId !== edit.viewId), edit.layout],
        }
        saveSeq++
        snapshot = { ...snapshot, layout: nextLayout, fingerprint: `tidy-saved-${saveSeq}` }
      }
      return { snapshot, committedFingerprint: snapshot.fingerprint, noChange: false }
    },
    watch: () => () => {},
  }
  const tab: any = { visible: true, navigation: { revision: 1, params: { mapId: 'tidy-map' } }, actions: { close: () => {} } }
  const useStore = (selector: (v: any) => any) =>
    selector(useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => state))
  const parsePos = (el: HTMLElement) => {
    const m = /translate\((-?\d+(?:\.\d+)?)px,\s*(-?\d+(?:\.\d+)?)px\)/.exec(el.style.transform)
    return m
      ? { x: Number.parseFloat(m[1]), y: Number.parseFloat(m[2]) }
      : { x: Number.parseFloat(el.style.left), y: Number.parseFloat(el.style.top) }
  }

  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  try {
    // 1) 非离线模式：渲染按钮、拖动锁定节点 a、点击整理、再撤销恢复
    await act(async () => {
      root.render(
        createElement(AtlasPane, {
          host,
          sessionId: 's-tidy',
          actions,
          useStore,
          useTabInfo: () => ({ tab }),
          ...onlineProps(() => snapshot.workspaceKey),
        }),
      )
    })
    const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    const openDetails = async (id: string) => {
      await act(async () => {
        container.querySelector<HTMLElement>(`.map-scene [data-node="${id}"]`)!.click()
      })
      assert.ok(container.querySelector('.inspector.open .inspector-head'), '应已打开节点详情')
    }
    const pinButton = (pinned: boolean) => {
      const pin = button(pinned ? '取消固定节点位置' : '固定节点位置')
      assert.ok(pin)
      assert.ok(pin.closest('.inspector-head'))
      assert.equal(pin.previousElementSibling?.textContent, '节点详情')
      assert.equal(pin.getAttribute('aria-pressed'), String(pinned))
      return pin
    }
    assert.equal(button('整理画布')?.disabled, false)
    assert.equal(button('取消本视图全部固定'), null)
    assert.equal(button('整理未锁定节点'), null)
    assert.equal(button('重置为纵向排列'), null)
    assert.equal(container.querySelector('button[aria-label*="田字型"]'), null)

    const nodeA = container.querySelector<HTMLElement>('[data-node="a"]')!
    const nodeB = container.querySelector<HTMLElement>('[data-node="b"]')!
    const startA = parsePos(nodeA)
    const startB = parsePos(nodeB)
    await act(async () => {
      nodeA.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }))
      nodeA.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 140, clientY: 120 }))
    })
    await act(async () => {
      nodeA.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 140, clientY: 120 }))
    })
    const pinnedA = parsePos(container.querySelector<HTMLElement>('[data-node="a"]')!)
    assert.equal(pinnedA.x, startA.x + 40)
    assert.equal(pinnedA.y, startA.y + 20)

    await act(async () => {
      button('整理画布')!.click()
    })
    const afterTidyA = parsePos(container.querySelector<HTMLElement>('[data-node="a"]')!)
    const afterTidyB = parsePos(container.querySelector<HTMLElement>('[data-node="b"]')!)
    assert.deepEqual(afterTidyA, pinnedA, '手动锁定节点坐标应保持零漂移')
    assert.notDeepEqual(afterTidyB, startB, '未锁定节点应被重新整理到更优位置')

    await act(async () => {
      container.querySelector('.reading-pane')!.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }),
      )
    })
    assert.deepEqual(parsePos(container.querySelector<HTMLElement>('[data-node="b"]')!), startB, '撤销应一步恢复整理前布局')

    // 2) a 已因拖动而固定。详情单独切换 b，再固定 c 使本视图全部固定。
    assert.ok(button('取消本视图全部固定'))
    await openDetails('b')
    assert.equal(pinButton(false).disabled, false)
    await act(async () => pinButton(false).click())
    assert.equal(pinButton(true).disabled, false)
    assert.deepEqual(parsePos(nodeB), startB)
    await act(async () => pinButton(true).click())
    assert.equal(pinButton(false).disabled, false)
    await act(async () => pinButton(false).click())
    await openDetails('c')
    await act(async () => pinButton(false).click())
    assert.equal(pinButton(true).disabled, false)
    assert.equal(button('整理画布')?.disabled, true)
    assert.ok(snapshot.layout!.views[0].nodes.every(n => n.manual))
    const allPinned = snapshot
    await act(async () => button('取消本视图全部固定')!.click())
    assert.equal(button('取消本视图全部固定'), null)
    assert.equal(button('整理画布')?.disabled, false)
    assert.equal(pinButton(false).disabled, false)
    assert.ok(snapshot.layout!.views[0].nodes.every(n => !n.manual))
    assert.deepEqual(parsePos(nodeA), pinnedA)

    // 3) 即使导出内容含固定节点，离线详情和工具栏也不渲染修改入口。
    await act(async () => {
      root.render(
        createElement(ReadingPane, {
          offline: true,
          host: { list: host.list, read: async () => allPinned },
          sessionId: 's-offline',
          actions,
          useStore,
          useTabInfo: () => ({ tab }),
          onLibrary: () => {},
        }),
      )
    })
    assert.ok(container.querySelector('.map-scene'))
    await openDetails('b')
    for (const label of ['整理画布', '取消本视图全部固定', '固定节点位置', '取消固定节点位置'])
      assert.equal(button(label), null)

    // 4) 在线只读地图保留固定状态提示，禁止修改。
    const savedCount = saveSeq
    await act(async () => {
      root.render(createElement(AtlasPane, {
        host: { ...host, read: async () => ({ ...snapshot, writable: false }) },
        sessionId: 's-tidy-readonly', actions, useStore, useTabInfo: () => ({ tab }),
        ...onlineProps(() => snapshot.workspaceKey),
      }))
    })
    await openDetails('b')
    assert.equal(pinButton(false).disabled, true)
    await act(async () => pinButton(false).click())
    assert.equal(saveSeq, savedCount)
  } finally {
    await act(async () => root.unmount())
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})

test('详情面板 100ms 防抖、滑入滑出动效、100ms 内双击取消打开不闪屏，且支持面板内直达子图', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://atlas.test' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
  let rafSeq = 0
  const flushRaf = () => {
    const batch = rafQueue.splice(0)
    for (const item of batch) item.cb(performance.now())
  }
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  class Observer {
    callback: (entries: unknown[]) => void
    constructor(callback: (entries: unknown[]) => void) { this.callback = callback }
    observe() { this.callback([{ contentRect: { width: 640, height: 600 } }]) }
    disconnect() {}
  }
  const replacements: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    ResizeObserver: Observer,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = ++rafSeq
      rafQueue.push({ id, cb })
      return id
    },
    cancelAnimationFrame: (id: number) => {
      const idx = rafQueue.findIndex(item => item.id === id)
      if (idx >= 0) rafQueue.splice(idx, 1)
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(replacements)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: false }) })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    value: () => ({ width: 640, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 640 }),
  })
  for (const name of ['setPointerCapture', 'releasePointerCapture']) {
    Object.defineProperty(dom.window.HTMLElement.prototype, name, { value: () => {} })
  }
  Object.defineProperty(dom.window.HTMLElement.prototype, 'hasPointerCapture', { value: () => true })

  const snapshot = await readSnapshot(new MemoryFiles(), 'map-a')
  let state: any = { maps: {}, pending: {}, selectedMapId: 'map-a' }
  const listeners = new Set<() => void>()
  const update = (next: any) => { state = next; listeners.forEach(fn => fn()) }
  const actions = {
    selectMap: (id: string) => update({ ...state, selectedMapId: id }),
    setReading: (key: string, reading: any) => update({ ...state, maps: { ...state.maps, [key]: reading } }),
    setPending: (key: string, pending: any) => update({ ...state, pending: { ...state.pending, [key]: pending } }),
    setCamera: (key: string, seed: any, viewId: string, camera: any) => {
      const reading = state.maps[key] ?? seed
      actions.setReading(key, { ...reading, cameras: { ...reading.cameras, [viewId]: camera } })
    },
  }
  const host = {
    list: async () => ({ maps: [{ id: 'map-a', title: '知识地图' }], diagnostics: [] }),
    read: async () => snapshot,
    watch: () => () => {},
  }
  const tab: any = { visible: true, navigation: { revision: 1, params: { mapId: 'map-a' } }, actions: { close: () => {} } }
  const useStore = (selector: (v: any) => any) =>
    selector(useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => state))
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  const readingState = () => Object.values(state.maps)[0] as any
  try {
    await act(async () => {
      root.render(createElement(ReadingPane, {
        offline: true, host, sessionId: 's-anim', actions, useStore,
        useTabInfo: () => ({ tab }), onLibrary: () => {},
      }))
    })
    const nodeA = container.querySelector<HTMLElement>('[data-node="a"]')!
    const nodeB = container.querySelector<HTMLElement>('[data-node="b"]')!
    const initialCamera = { ...readingState().cameras.root }

    // 1) 单击普通节点：0ms 立即高亮，100ms 内面板未出现；超过 100ms 后挂载并在 rAF 切入 .open，同时联动移动相机
    await act(async () => { nodeB.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    assert.equal(readingState().selectedNodeId, 'b')
    assert.equal(readingState().detailHidden, true)
    assert.equal(container.querySelector('.inspector'), null)
    assert.deepEqual(readingState().cameras.root, initialCamera)
    await act(async () => { await wait(130) })
    assert.equal(readingState().detailHidden, false)
    const mounted = container.querySelector('.inspector')!
    assert.ok(mounted)
    assert.ok(!mounted.classList.contains('open'), '首帧应先处于滑入起点再经 rAF 切入 .open')
    await act(async () => { flushRaf(); flushRaf() })
    assert.ok(container.querySelector('.inspector.open'))
    assert.notDeepEqual(readingState().cameras.root, initialCamera)

    // 2) 关闭时进入滑出态（移除 .open 但不立即卸载），中途再点节点取消卸载无缝滑回，正式滑出结束后卸载
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="关闭笔记"]')!.click() })
    const closing = container.querySelector('.inspector')
    assert.ok(closing && !closing.classList.contains('open'), '关闭时应先移除 .open 播放滑出动画')
    await act(async () => { nodeA.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await act(async () => { await wait(130); flushRaf(); flushRaf() })
    assert.ok(container.querySelector('.inspector.open'), '滑出中途点击新节点应平滑滑回打开态')
    assert.ok(container.querySelector('.inspector-drill-btn'), '子图节点详情应提供进入子图按钮')

    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="关闭笔记"]')!.click() })
    assert.ok(container.querySelector('.inspector') && !container.querySelector('.inspector.open'))
    await act(async () => { await wait(420) })
    assert.equal(container.querySelector('.inspector'), null, '滑出动画完成后应卸载面板')

    // 3) 100ms 内双击子图节点：取消防抖，零闪屏直接进入子图，且父视图相机未发生意外移动
    const beforeDrillCamera = { ...readingState().cameras.root }
    await act(async () => {
      nodeA.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      nodeA.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(container.querySelector('.inspector'), null, '100ms 内双击子图不应闪出详情面板')
    await act(async () => { await wait(560) })
    assert.equal(readingState().viewId, 'child')
    assert.deepEqual(readingState().cameras.root, beforeDrillCamera)
  } finally {
    await act(async () => root.unmount())
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})

test('全部导图管理页采用类文件管理器交互：单击选中、再单击重命名、双击打开', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of [
    ['window', dom.window],
    ['document', dom.window.document],
    ['Element', dom.window.Element],
    ['HTMLElement', dom.window.HTMLElement],
    ['Node', dom.window.Node],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ] as const) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const opened: string[] = []
  const renamed: [string, string, string][] = []
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  try {
    await act(async () => {
      root.render(createElement(MapLibrary, {
        listing: {
          maps: [{ id: 'm1', title: '导图一' }, { id: 'm2', title: '导图二' }],
          diagnostics: [],
          library: { version: 'v1', workspaceKey: 'ws-1', data: { schemaVersion: 1, folders: [], mapFolders: {} } },
        },
        loading: false,
        error: '',
        refresh: () => {},
        open: (id: string) => opened.push(id),
        rename: async (id: string, title: string, prev: string) => { renamed.push([id, title, prev]) },
        save: async () => {},
        purge: async () => {},
        cleanupCreate: async () => {},
        trash: false,
        setTrash: () => {},
      }))
    })
    const btn1 = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.library-map button.library-row')).find(b => b.textContent?.includes('导图一'))!
    const btn2 = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.library-map button.library-row')).find(b => b.textContent?.includes('导图二'))!

    // 1. 单击仅选中，不打开且不进入重命名
    await act(async () => {
      btn1().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    assert.equal(opened.length, 0)
    assert.equal(container.querySelector('.library-inline-form'), null)
    assert.equal(btn1().getAttribute('aria-selected'), 'true')

    // 2. 间隔后再单击已选中项，进入行内重命名并提交
    await wait(370)
    await act(async () => {
      btn1().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    await act(async () => { await wait(420) })
    const input = container.querySelector<HTMLInputElement>('.library-inline-form input')
    assert.ok(input, '慢速二次单击应进入重命名')
    assert.equal(input!.value, '导图一')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '导图一改')
      input!.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await act(async () => {
      container.querySelector<HTMLFormElement>('.library-inline-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    })
    assert.deepEqual(renamed, [['m1', '导图一改', '导图一']])

    // 3. 双击直接打开目标导图且不触发重命名
    await act(async () => {
      btn2().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }))
      btn2().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 2 }))
      btn2().dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    await act(async () => { await wait(420) })
    assert.deepEqual(opened, ['m2'])
    assert.equal(container.querySelector('.library-inline-form'), null)
  } finally {
    await act(async () => root.unmount())
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})

test('016 US2: 异常态图内点击零弹窗死循环，冲突隐藏无效重试，readonly 显示重新读取，空标题点完成禁空提示并留在编辑态', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://atlas.test' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  class Observer {
    callback: (entries: unknown[]) => void
    constructor(callback: (entries: unknown[]) => void) { this.callback = callback }
    observe() { this.callback([{ contentRect: { width: 480, height: 600 } }]) }
    disconnect() {}
  }
  const replacements: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    ResizeObserver: Observer,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(replacements)) {
    originals.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
  }
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: true }) })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    value: () => ({ width: 236, height: 100, x: 0, y: 0, top: 0, left: 0, bottom: 100, right: 236 }),
  })
  for (const name of ['setPointerCapture', 'releasePointerCapture'])
    Object.defineProperty(dom.window.HTMLElement.prototype, name, { value: () => {} })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'hasPointerCapture', { value: () => true })

  const snapshot = await readSnapshot(new MemoryFiles(), 'map-a')
  let state: any = { maps: {}, pending: {}, selectedMapId: 'map-a' }
  const listeners = new Set<() => void>()
  const update = (next: any) => { state = next; listeners.forEach(fn => fn()) }
  const actions = {
    selectMap: (id: string) => update({ ...state, selectedMapId: id }),
    setReading: (key: string, reading: any) => update({ ...state, maps: { ...state.maps, [key]: reading } }),
    setPending: (key: string, pending: any) => update({ ...state, pending: { ...state.pending, [key]: pending } }),
    setCamera: () => {},
  }
  const host: any = {
    list: async () => listing(snapshot.workspaceKey),
    read: async () => snapshot,
    commitEdit: async () => {
      throw Object.assign(new Error('磁盘已被外部修改'), { code: 'version_conflict' })
    },
    watch: () => () => {},
  }
  const tab: any = { visible: true, navigation: { revision: 0 }, actions: { close: () => {} } }
  const useStore = (selector: (v: any) => any) =>
    selector(useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => state))
  const StubBodyEditor = stubBodyEditor()

  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(ReadingPane, {
        host,
        sessionId: 's-us2',
        actions,
        useStore,
        useTabInfo: () => ({ tab }),
        onLibrary: () => {},
        ...onlineProps(() => snapshot.workspaceKey),
        bodyEditor: StubBodyEditor,
      }))
    })
    const nodeB = container.querySelector<HTMLElement>('[data-node="b"]')!
    const nodeA = container.querySelector<HTMLElement>('[data-node="a"]')!
    await act(async () => { nodeB.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    const editBtn = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.detail-footer button')).find(b => b.textContent === '编辑' || b.textContent === '完成')!
    await act(async () => { editBtn().click() })
    assert.equal(editBtn().textContent, '完成')

    // 1) 清空标题后点“完成”：弹出禁空提示且停留在编辑态
    const titleInput = container.querySelector<HTMLInputElement>('input[aria-label="节点标题"]')!
    const setVal = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setVal.call(titleInput, '   ')
      titleInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await act(async () => { editBtn().click() })
    assert.equal(editBtn().textContent, '完成', '标题为空点完成必须留在编辑态')
    assert.ok(container.textContent?.includes('标题不能为空'), '必须弹出明确禁空提示')

    // 2) 填入有效标题并点“完成”：立即退出编辑态，后台保存触发 version_conflict
    await act(async () => {
      setVal.call(titleInput, '更新标题')
      titleInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await act(async () => { editBtn().click() })
    assert.equal(editBtn().textContent, '编辑', '合法标题点完成应立即退出编辑态')

    // 3) 冲突异常态下图内点击其他节点、关闭详情均零阻断弹窗
    await act(async () => { nodeA.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    assert.equal(container.querySelector('[aria-label="处理未保存修改"]'), null, '异常态图内点击节点不得弹出阻断框')
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="关闭笔记"]')!.click() })
    assert.equal(container.querySelector('[aria-label="处理未保存修改"]'), null, '异常态关闭详情不得弹出阻断框')

    // 4) SaveStatus 弹层在冲突态隐藏无效“重试保存”，保留“放弃并重载”
    await act(async () => { container.querySelector<HTMLButtonElement>('.layout-save-status')!.click() })
    const popoverText = container.querySelector('.layout-save-popover')?.textContent ?? ''
    assert.ok(!popoverText.includes('重试保存'), '冲突态不得展示假死重试按钮')
    assert.ok(popoverText.includes('放弃并重载'))

    // 5) 跨图离开“全部导图”弹出离开框，同样隐藏无效“重试保存并继续”
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '全部导图')!.click()
    })
    const leaveDialog = container.querySelector('[aria-label="处理未保存修改"]')!
    assert.ok(leaveDialog)
    assert.ok(!leaveDialog.textContent?.includes('重试保存并继续'), '冲突态离开框不得展示无效重试')
    assert.ok(leaveDialog.textContent?.includes('放弃修改并继续'))
    assert.ok(leaveDialog.textContent?.includes('保留并取消离开'))

    // 6) SaveStatus 只读（缺失资源）态展示“重新读取”，不误报保存死锁
    let reloaded = false
    await act(async () => {
      root.render(createElement(SaveStatus, {
        status: {
          state: 'readonly',
          detail: '本地图片缺失，当前只读',
          discard: () => {},
          canDiscard: false,
          reload: () => { reloaded = true },
        },
      }))
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.layout-save-status')!.click() })
    const roText = container.querySelector('.layout-save-popover')?.textContent ?? ''
    assert.ok(roText.includes('只读（资源缺失）'))
    assert.ok(roText.includes('重新读取'))
    assert.ok(!roText.includes('重试保存'))
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('.layout-save-popover button')).find(b => b.textContent === '重新读取')!.click()
    })
    assert.equal(reloaded, true)
  } finally {
    await act(async () => root.unmount())
    for (const [k, orig] of originals) {
      if (orig) Object.defineProperty(globalThis, k, orig)
      else Reflect.deleteProperty(globalThis, k)
    }
    dom.window.close()
  }
})

test('016 US3: 读取遇锁自动静默 safe 自愈直接展示画布；损坏锁定提供单按钮确认解锁并自动重载', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://atlas.test' })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  class Observer {
    callback: (entries: unknown[]) => void
    constructor(callback: (entries: unknown[]) => void) { this.callback = callback }
    observe() { this.callback([{ contentRect: { width: 480, height: 600 } }]) }
    disconnect() {}
  }
  const replacements: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    ResizeObserver: Observer,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(replacements)) {
    originals.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
  }
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: true }) })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    value: () => ({ width: 236, height: 100, x: 0, y: 0, top: 0, left: 0, bottom: 100, right: 236 }),
  })
  for (const name of ['setPointerCapture', 'releasePointerCapture'])
    Object.defineProperty(dom.window.HTMLElement.prototype, name, { value: () => {} })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'hasPointerCapture', { value: () => true })

  const snapshot = await readSnapshot(new MemoryFiles(), 'map-a')
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.querySelector('#root')!
  const root = createRoot(container)
  const makeEnv = (host: any) => {
    let state: any = { maps: {}, pending: {}, selectedMapId: 'map-a' }
    const listeners = new Set<() => void>()
    const update = (next: any) => { state = next; listeners.forEach(fn => fn()) }
    const actions = {
      selectMap: (id: string) => update({ ...state, selectedMapId: id }),
      setReading: (key: string, reading: any) => update({ ...state, maps: { ...state.maps, [key]: reading } }),
      setPending: (key: string, pending: any) => update({ ...state, pending: { ...state.pending, [key]: pending } }),
      setCamera: () => {},
    }
    const useStore = (selector: (v: any) => any) =>
      selector(useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => state))
    const tab: any = { visible: true, navigation: { revision: 0 }, actions: { close: () => {} } }
    return { actions, useStore, tab, host }
  }
  try {
    // 场景 A：合法中断锁 -> 客户端遇 recovery_required 自动静默 safe 恢复，无需点击直接打开画布
    const modesA: string[] = []
    const envA = makeEnv({
      list: async () => ({ maps: [{ id: 'map-a', title: '知识地图' }], diagnostics: [], library: { version: 'v1', workspaceKey: snapshot.workspaceKey, data: { schemaVersion: 1, folders: [], mapFolders: {} } } }),
      read: async () => { throw Object.assign(new Error('地图存在待恢复操作'), { code: 'recovery_required' }) },
      recoverMap: async (_id: string, _ws: string, _sig: AbortSignal, mode = 'safe') => {
        modesA.push(mode)
        return { outcome: 'rolled_back', message: '已自动无损回退至提交前状态。', snapshot }
      },
      watch: () => () => {},
    })
    await act(async () => {
      root.render(createElement(ReadingPane, {
        host: envA.host, sessionId: 's-us3-a', actions: envA.actions, useStore: envA.useStore,
        useTabInfo: () => ({ tab: envA.tab }), onLibrary: () => {},
        ...onlineProps(() => snapshot.workspaceKey),
      }))
    })
    assert.deepEqual(modesA, ['safe'])
    assert.equal(container.querySelectorAll('.map-scene').length, 1, '合法锁自动恢复后应直接显示导图画布')

    // 场景 B：损坏锁 -> safe 返回 manual_unlock_required，错误区呈现单按钮确认解锁 -> force_unlock 后自动载入
    const modesB: string[] = []
    const envB = makeEnv({
      list: async () => ({ maps: [], diagnostics: [], library: { version: 'v1', workspaceKey: snapshot.workspaceKey, data: { schemaVersion: 1, folders: [], mapFolders: {} } } }),
      read: async () => { throw Object.assign(new Error('地图存在待恢复操作'), { code: 'recovery_required' }) },
      recoverMap: async (_id: string, _ws: string, _sig: AbortSignal, mode = 'safe') => {
        modesB.push(mode)
        if (mode === 'safe') {
          return {
            outcome: 'manual_unlock_required',
            message: '异常锁定记录已损坏，无法自动无损回退',
            affectedPaths: ['.transactions/active.json'],
            canForceUnlock: true,
          }
        }
        return { outcome: 'unlocked', message: '已解除异常锁定并保留当前磁盘内容。', snapshot }
      },
      watch: () => () => {},
    })
    await act(async () => {
      root.render(createElement(ReadingPane, {
        key: 'corrupt-case',
        host: envB.host, sessionId: 's-us3-b', actions: envB.actions, useStore: envB.useStore,
        useTabInfo: () => ({ tab: envB.tab }), onLibrary: () => {},
        ...onlineProps(() => snapshot.workspaceKey),
      }))
    })
    assert.deepEqual(modesB, ['safe'])
    const unlockBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.status-region button')).find(b => b.textContent?.includes('解除异常锁定（保留当前磁盘内容）'))
    assert.ok(unlockBtn, '损坏锁应展示单个兜底解锁按钮')
    await act(async () => { unlockBtn!.click() })
    const confirmBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.status-region button')).find(b => b.textContent?.includes('确认解除异常锁定'))
    assert.ok(confirmBtn, '应要求二次确认')
    await act(async () => { confirmBtn!.click() })
    assert.deepEqual(modesB, ['safe', 'force_unlock'])
    assert.equal(container.querySelectorAll('.map-scene').length, 1, 'force_unlock 后应自动重载并展示导图')
  } finally {
    await act(async () => root.unmount())
    for (const [k, orig] of originals) {
      if (orig) Object.defineProperty(globalThis, k, orig)
      else Reflect.deleteProperty(globalThis, k)
    }
    dom.window.close()
  }
})
