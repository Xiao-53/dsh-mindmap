import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { Context } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import manifest from '../../package.json' with { type: 'json' }
import { onCompletedMapChange, registerCompletedMapNavigation } from '../../src/client/open-completed-map.ts'
import { createOfflineHtml } from '../../src/client/export-html.ts'
import { sampleMap } from '../support/maps.ts'

const require = createRequire(import.meta.url)
const dshRange = '>=0.3.0-rc.2 <0.4.0-0'

test('0.5 客户端只注入宿主服务，共享运行时由宿主提供', () => {
  assert.equal(manifest.version, '0.5.0-preview.1')
  assert.equal(manifest.engines.node, '^24.22.3 || >=26.13.1')
  assert.equal(manifest.engines.dsh, dshRange)
  assert.deepEqual(manifest.dsh.client.inject.toSorted(), [
    '@deepseek-ai/dsh-api-gateway',
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-api-workspace-files',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-input-trigger',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-client-ui-sidebar-right',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-theme',
  ])
  assert.deepEqual(manifest.peerDependencies, {
    '@deepseek-ai/cordis': '~4.2.0',
    '@deepseek-ai/dsh-client-store': dshRange,
    '@deepseek-ai/dsh-error': dshRange,
    '@deepseek-ai/dsh-skill': dshRange,
    '@deepseek-ai/dsh-tools': dshRange,
    '@deepseek-ai/dsh-typert-protocol': dshRange,
    react: '^19.3.1',
    'react-dom': '^19.3.1',
    zod: '^4.0.0',
  })
  for (const name of Object.keys(manifest.peerDependencies)) {
    assert.ok(!Object.hasOwn(manifest.dependencies, name), name)
  }
})

interface ClientModule {
  id: string
  factory: (load: (name: string) => unknown) => any
  meta: () => { stylesheets: Record<string, { text: () => string }> }
}

let moduleEntry!: ClientModule
let appendedStyles = 0
runInNewContext(await readFile('lib/client.js', 'utf8'), {
  window: { __ModuleLoader__: { load: (entry: ClientModule) => { moduleEntry = entry } } },
  document: {
    createElement: () => ({ textContent: '', getElementsByTagName: () => [], remove: () => {} }),
    head: { append: () => { appendedStyles++ }, appendChild: () => { appendedStyles++ } },
    documentElement: { style: {} },
  },
  AbortSignal, AbortController, setTimeout, clearTimeout, console,
})

// 从产物的默认参数取出构建时注入的脚本，避免把离线 React 误计为在线依赖。
const factory = moduleEntry.factory.toString()
const source = ts.createSourceFile('factory.js', factory, ts.ScriptTarget.Latest)
function findViewer(node: ts.Node): ts.StringLiteralLike | undefined {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'createOfflineHtml') {
    const value = node.parameters[3]?.initializer
    assert.ok(value && ts.isStringLiteralLike(value), '缺少内嵌离线查看器')
    return value
  }
  return ts.forEachChild(node, findViewer)
}
const viewer = findViewer(source)
assert.ok(viewer)

test('在线工厂外置共享模块，宿主接管三份样式表和内嵌字体', async () => {
  assert.equal(moduleEntry.id, manifest.name)
  const online = factory.slice(0, viewer.getStart(source)) + factory.slice(viewer.end)
  assert.doesNotMatch(online, /node_modules\/(?:react|react-dom|@deepseek-ai\/(?:cordis|dsh-client-store)|zod)\/|react\.transitional\.element/)
  // Cordis 只用于类型，react-dom/client 只用于离线入口，在线工厂不一定有对应的 require。
  const build = await readFile('scripts/build.mjs', 'utf8')
  const external = /external:\s*\[([^\]]*)\]/.exec(build)
  assert.ok(external)
  const names = Array.from(external[1].matchAll(/['"]([^'"]+)['"]/g), m => m[1])
  for (const name of ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store', 'zod']) {
    assert.ok(names.includes(name), name)
  }
  const { stylesheets } = moduleEntry.meta()
  assert.deepEqual(Object.keys(stylesheets).sort(), [
    'src/client/styles/atlas.css',
    'src/client/styles/dark.css',
    'src/client/styles/katex-math.css',
  ])
  for (const [path, sheet] of Object.entries(stylesheets)) {
    const css = sheet.text()
    assert.ok(css.trim(), path)
    if (path.endsWith('/katex-math.css')) {
      assert.match(css, /DSHAtlasKaTeX_/)
      assert.match(css, /url\(["']?data:font\/woff2;base64,d09GMg/)
      assert.doesNotMatch(css, /url\((?!\s*["']?data:font\/woff2;base64,)/i)
    } else {
      assert.equal(css, await readFile(path, 'utf8'))
    }
  }
})

test('实际客户端产物在严格 Cordis 插件上下文挂载后可从侧栏调用 dshAtlas，卸载清理入口', async () => {
  const ctx = new Context()
  const calls: any[] = []
  let registration: any
  let activeTabs = 0
  const imports = new Set<string>()
  const client = moduleEntry.factory(name => {
    imports.add(name)
    return name === '@deepseek-ai/dsh-client-store'
      ? { defineStore: (config: unknown) => config } : require(name)
  })
  for (const name of ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-store', 'zod']) {
    assert.ok(imports.has(name), name)
  }
  assert.ok(client.inject.includes('theme'))
  new TypertRegistry(ctx)
  ctx.provide('connection', {
    interactions: 'none',
    rpc: {
      open: () => {},
      call: async (_path: string, endpoint: string, payload: any) => {
        calls.push({ endpoint, ...payload.args })
        return { ok: true, value: JSON.stringify({ ok: true, value: { maps: [], diagnostics: [] } }) }
      },
    },
  } as any)
  ctx.provide('slots', {
    inject: (_name: string, callback: () => unknown) => callback(),
    register: (options: any) => { registration = options; return () => { registration = undefined } },
  } as any)
  let mounted = 's1'
  ctx.provide('sidebarRight', { mounted: { getSnapshot: () => mounted }, registerCloseHandler: () => () => {} } as any)
  ctx.provide('sidebarRightTabs', { register: () => { activeTabs++; return () => { activeTabs-- } } } as any)
  ctx.provide('remote.workspaceFiles', {} as any)
  ctx.provide('inputTriggers', { registerSource: () => () => {} } as any)
  ctx.provide('theme', {} as any)
  let workspace = '/one'
  let binding = {
    ctx: ctx.extend(),
    session: { projections: { faceOf: (key: string) => ({ getSnapshot: () => key === 'workingDirectory' ? workspace : undefined }) } },
  }
  ctx.provide('sessions', { binding: () => binding } as any)
  let writable = false
  const inserted: unknown[][] = []
  ctx.provide('conversation', { input: { for: (target: Context) => {
    assert.equal(target, binding.ctx)
    return {
      canInsertReferences: () => writable,
      addReferences: (refs: unknown[]) => { inserted.push([...refs]); return true },
    }
  } } } as any)
  try {
    await ctx.plugin(gateway)
    const fiber = ctx.plugin(client)
    await fiber
    assert.equal(activeTabs, 1)
    assert.equal(appendedStyles, 0)
    const projected = registration.inject('s1')
    assert.equal('insertText' in projected, false)
    const host = projected.host
    assert.equal(typeof host.cleanupOrphanAssets, 'function')
    assert.equal(typeof host.compactRetired, 'function')
    const listing = await host.list(new AbortController().signal)
    assert.equal(listing.maps.length, 0)
    assert.equal(listing.diagnostics.length, 0)
    assert.equal(calls[0].endpoint, 'dshAtlas/request')
    assert.equal(calls[0].workspaceFileScopeId, 's1')
    assert.equal(JSON.parse(calls[0].payload).op, 'list')
    const ref = { source: 'dsh-mindmap', ref: 'a', label: '甲' }
    assert.equal(projected.getSessionWorkspaceKey(), '/one')
    assert.equal(projected.addReference(ref, '/one'), false)
    writable = true
    workspace = '/two'
    assert.equal(projected.getSessionWorkspaceKey(), '/two')
    assert.equal(projected.addReference(ref, '/one'), false)
    workspace = '/one'
    assert.equal(projected.addReference(ref, '/one'), true)
    mounted = 's2'
    assert.equal(projected.addReference(ref, '/one'), false)
    mounted = 's1'
    binding = { ...binding, ctx: ctx.extend() }
    assert.equal(projected.addReference(ref, '/one'), false)
    assert.deepEqual(inserted, [[ref]])
    await fiber.dispose()
    assert.equal(activeTabs, 0)
    assert.equal(appendedStyles, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('工具导航只接受同一目录的实时成功结果，按目录和操作去重，清理只刷新', t => {
  const opened: unknown[] = []
  const changed: string[] = []
  let workspace = '/one'
  let revision = 0
  let change: { kind: string; entries: unknown[] } = { kind: 'replace', entries: [] }
  let entries: unknown[] = []
  let publish!: () => void
  const binding = {
    sessionId: 's1',
    session: { projections: { faceOf: () => ({ getSnapshot: () => workspace }) } },
    eventSource: {
      getSnapshot: () => ({ revision, change, entries, hasMore: false }),
      subscribe: (listener: () => void) => { publish = listener; return () => {} },
    },
  }
  const subscribe = () => () => {}
  t.after(onCompletedMapChange(key => changed.push(key)))
  registerCompletedMapNavigation({
    effect: (setup: () => () => void) => t.after(setup()),
    sessions: { binding: () => binding, list: { subscribe } },
    sidebarRight: {
      mounted: { getSnapshot: () => 's1', subscribe },
      openTab: (...args: unknown[]) => opened.push(args),
    },
  } as unknown as Context)
  function emit(event: object, kind = 'append') {
    change = { kind, entries: [{ type: 'event', event }] }
    entries = kind === 'replace' ? change.entries : [...entries, ...change.entries]
    revision++
    publish()
  }
  const call = (callId: string, name = 'atlas_create') => ({ type: 'tool/call', data: { callId, name } })
  function result(toolCallId: string, { operationId = toolCallId, status = 'success', cancelled = false } = {}) {
    const text = JSON.stringify({ status, mapId: 'map-a', operationId })
    const error = cancelled ? { name: 'ApprovalError', code: 'APPROVAL_CANCELLED' } : undefined
    const message = { role: 'tool', toolCallId, isError: cancelled, content: [{ type: 'text', text }] }
    emit({ type: 'tool/result', data: { error, message } })
  }

  emit(call('pending'))
  emit(call('history'), 'replace')
  result('history')
  result('pending')
  emit(call('moved'))
  workspace = '/two'
  result('moved')
  emit(call('failed'))
  result('failed', { status: 'failed' })
  emit(call('cancelled'))
  result('cancelled', { cancelled: true })
  emit(call('preview', 'atlas_apply'))
  result('preview', { status: 'preview_required' })
  assert.deepEqual(changed, [])
  emit(call('cleanup', 'atlas_cleanup_create'))
  result('cleanup')
  assert.deepEqual(changed, ['/two'])
  assert.deepEqual(opened, [])

  emit(call('created'))
  result('created')
  result('created')
  assert.deepEqual(changed, ['/two', '/two'])
  emit(call('retry'))
  result('retry', { operationId: 'created' })
  workspace = '/one'
  emit(call('updated', 'atlas_apply'))
  result('updated', { operationId: 'created' })
  assert.equal(changed.at(-1), '/one')
  assert.deepEqual(opened, [
    ['dsh-mindmap', { params: { mapId: 'map-a', workspaceKey: '/two', autoOpen: true } }],
    ['dsh-mindmap', { params: { mapId: 'map-a', workspaceKey: '/one', autoOpen: true } }],
  ])
})

test('SC-005 无豁免时按 SemVer 核验 DSH 和 Node.js 版本边界', () => {
  const { satisfies } = require('semver')
  for (const [engine, accepted, rejected] of [
    ['dsh', ['0.3.0-rc.2', '0.3.0', '0.3.1'], ['0.2.2', '0.3.0-rc.1', '0.4.0-0', '0.4.0-rc.1', '0.4.0']],
    ['node', ['24.22.3', '26.13.1'], ['24.19.0', '25.0.0', '26.13.0']],
  ] as const) {
    const range = manifest.engines[engine]
    for (const version of accepted) assert.ok(satisfies(version, range, { includePrerelease: true }), version)
    for (const version of rejected) assert.ok(!satisfies(version, range, { includePrerelease: true }), version)
  }
})

test('离线 HTML 自带 React 19、三份样式及字体，仅导出阅读数据', () => {
  const script = viewer.text
  assert.match(script, /react\.transitional\.element/)
  assert.match(script, /react-dom-client\.production\.js/)
  assert.match(script, /\.version=["']19\.\d+\.\d+["']/)
  assert.doesNotMatch(script, /\buseTheme\b|__ModuleLoader__|@deepseek-ai\/|\b(?:sidebarRight|inputTriggers|dshAtlas|sessionDirectory)\b/)

  // 解码离线脚本的字符串字面量后逐份比对，兼容构建器转义中文和换行。
  const styles = new Set<string>()
  function collectStyles(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && node.text.includes('.dsh-atlas')) styles.add(node.text.trim())
    ts.forEachChild(node, collectStyles)
  }
  collectStyles(ts.createSourceFile('offline.js', script, ts.ScriptTarget.Latest))
  for (const [path, sheet] of Object.entries(moduleEntry.meta().stylesheets)) {
    assert.ok(styles.has(sheet.text().trim()), path)
  }
  assert.ok(script.includes('DSHAtlasKaTeX_') && script.includes('data:font/woff2;base64,'))
  const map = sampleMap()
  const layout = { schemaVersion: 2 as const, mapId: map.id, views: [] }
  const snapshot = {
    map, notes: { a: '可分享正文' }, resources: {},
    workspaceKey: 'C:/Users/private-user/atlas', fingerprint: 'private-fingerprint',
    files: [{ path: '/home/private-user/map.json', version: '1', digest: 'private-digest' }],
    sessionId: 'private-session', draft: 'private-draft', credentials: { token: 'private-token' },
  }
  const html = createOfflineHtml(snapshot, layout, map.rootViewId, script)
  const data = /<script id="atlas-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)
  assert.ok(data)
  assert.deepEqual(JSON.parse(data[1]), { map, notes: snapshot.notes, resources: {}, layout, viewId: map.rootViewId })
  assert.ok(html.includes(script.replaceAll('</script', '<\\/script')))
  assert.doesNotMatch(html, /private-(?:user|fingerprint|digest|session|draft|token)|[a-z]:[\\/]Users[\\/]|\/home\/|\/Users\/|file:\/\/\//i)
})
