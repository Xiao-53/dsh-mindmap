import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'
import { posix } from 'node:path'
import { sampleMap } from '../support/maps.ts'
import { requestMethod } from '../../src/shared/rpc.ts'
import type {} from '../../src/server/map-service.ts'
import manifest from '../../package.json' with { type: 'json' }
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
const { TYPERT } = await import(pathToFileURL(resolve('lib/typert.js')).href)
const plugin = await import(pathToFileURL(resolve('lib/index.js')).href)
const workspaceChanged = '会话工作目录已变更，请刷新切换至当前工作目录'
test('构建后的插件通过真实 Cordis/Typert/Gateway 绑定会话并检查授权', async () => {
  const ctx = new Context()
  new TypertRegistry(ctx)
  ctx.typert.register(validateTypertManifest(manifest.name, TYPERT))
  let denied = false
  const decisions: any[] = []
  ctx.provide('remoteAccess', {
    decide(request: any) {
      decisions.push(request)
      return denied
        ? { kind: 'deny', reason: 'test-denied' }
        : { kind: 'allow' }
    },
  } as any)
  ctx.typert.resources.register('session', { field: 'workspaceFileScopeId' })
  ctx.typert.lookups.register('workspaceFileScope', {
    parameter: 'workspaceFileScope',
    wire: 'workspaceFileScopeId',
    resource: 'session',
    hostTypeSymbol: '@deepseek-ai/dsh-api-workspace-files#WorkspaceFileScope',
    wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
    resolve: async (id) => ({
      sessionId: id,
      workspaceRoot: id === 's1' ? '/one' : '/two',
    }),
  })
  const content = new TextEncoder().encode(JSON.stringify(sampleMap()))
  ctx.provide('fs', {
    resolve: async (path: string, options?: { cwd?: string }) => ({
      targetKey: posix.resolve(options?.cwd ?? '/', path),
      displayPath: path,
    }),
    contains: (a: any, b: any) =>
      b.targetKey === a.targetKey || b.targetKey.startsWith(a.targetKey + '/'),
    lstat: async () => undefined,
    stat: async () => undefined,
  } as any)
  ctx.provide('workspaceFiles', {
    readBytes: async (scope: any, path: string) => ({
      version: '1',
      data: content,
      offset: 0,
      eof: true,
      absolutePath: `${scope.workspaceRoot}/${path}`,
    }),
    stat: async (_scope: any, path: string) => {
      if (path.endsWith('/map.json')) return { version: '1' }
      throw Object.assign(new Error('missing'), {
        code: 'workspace-file/not-found',
      })
    },
  } as any)
  const gateway = new TypertGatewayService(ctx, {})
  plugin.apply(ctx)
  const signal = new AbortController().signal
  const peer = {
    id: 'peer',
    ctx,
    principal: { kind: 'test-peer' },
    signal,
    interactions: 'none',
    dispose: async () => {},
  } as any
  const invoke = async (id: string, payload: object) =>
    gateway.invoke({
      namespace: 'dshAtlas',
      method: 'request',
      args: { workspaceFileScopeId: id, payload: JSON.stringify(payload) },
      peer,
    })
  try {
    const one = JSON.parse(
      (await invoke('s1', { op: 'read', mapId: 'map-a' })) as string,
    )
    const two = JSON.parse(
      (await invoke('s2', { op: 'read', mapId: 'map-a' })) as string,
    )
    assert.equal(one.ok, true)
    assert.equal(two.ok, true)
    assert.equal(one.value.workspaceKey, '/one')
    assert.equal(two.value.workspaceKey, '/two')
    assert.ok(
      decisions.some(
        (d) =>
          d.action === 'dshAtlas/request' &&
          d.resources.some((r: any) => r.kind === 'session' && r.id === 's1'),
      ),
    )
    const bad = JSON.parse(
      (await invoke('s1', { op: 'read', mapId: '../other' })) as string,
    )
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'invalid_data')
    const normalized = JSON.parse(
      (await invoke('s1', {
        op: 'read',
        mapId: 'map-a',
        expectedWorkspaceKey: '/one/',
      })) as string,
    )
    assert.equal(normalized.ok, true)
    const changed = JSON.parse(
      (await invoke('s2', {
        op: 'read',
        mapId: 'map-a',
        expectedWorkspaceKey: '/one',
      })) as string,
    )
    assert.equal(changed.code, 'workspace_changed')
    assert.equal(changed.message, workspaceChanged)
    denied = true
    await assert.rejects(
      invoke('s1', { op: 'read', mapId: 'map-a' }),
      /access denied/,
    )
    const schema = requestMethod.input({ strict: true }).create()
    assert.throws(() => schema.parse({ workspaceFileScopeId: 's1', payload: '{}', extra: true }))
  } finally {
    await ctx.fiber.dispose()
  }
})

test('purgeMaps 首次等待 __library__ 期间切换目录或降为只读，不写 purgingMapIds', async () => {
  const ctx = new Context()
  new TypertRegistry(ctx)
  const scope = { workspaceRoot: '/one', sessionId: SessionId('s1') }
  const session = { id: scope.sessionId, header: { cwd: scope.workspaceRoot }, mode: 'workspace-write' }
  const library = JSON.stringify({
    schemaVersion: 1, folders: [], mapFolders: {},
    deletedMapIds: ['map-a'], deletedMapTitles: { 'map-a': '待删除' },
  })
  let checks = 0
  let reads = 0
  let writes = 0
  let gate: Promise<void>
  ctx.provide('sessions', { get: (id: string) => id === session.id ? session : undefined } as any)
  ctx.provide('sandboxPolicy', {
    resolve: ({ session: source }: { session: typeof session }) => {
      checks++
      return { workspaceRoot: source.header.cwd, mode: source.mode }
    },
  } as any)
  ctx.provide('fs', {
    resolve: async (path: string, options?: { cwd?: string }) => ({ targetKey: posix.resolve(options?.cwd ?? '/', path) }),
    contains: (a: any, b: any) => b.targetKey.startsWith(a.targetKey + '/'),
    lstat: async () => undefined,
    stat: async () => ({ version: '1' }),
    readText: async () => {
      reads++
      return library
    },
    writeText: async () => {
      writes++
      throw new Error('不得写入图库')
    },
  } as any)
  ctx.provide('workspaceFiles', {
    list: async () => {
      await gate
      return { entries: [], truncated: false }
    },
  } as any)
  plugin.apply(ctx)
  const request = async (payload: object) => JSON.parse(await ctx.dshAtlas.request(
    scope, JSON.stringify({ expectedWorkspaceKey: '/one', ...payload }), new AbortController().signal,
  ))
  try {
    for (const code of ['workspace_changed', 'permission_denied']) {
      session.header.cwd = '/one'
      session.mode = 'workspace-write'
      checks = reads = 0
      // compactRetired 在 list 等待，占住构建产物内部的 __library__ 队列。
      let release!: () => void
      gate = new Promise<void>(resolve => { release = resolve })
      const compact = request({ op: 'compactRetired' })
      const purge = request({ op: 'purge', mapIds: ['map-a'], version: '1' })
      await setImmediate()
      const waiting = { checks, reads }
      if (code === 'workspace_changed') session.header.cwd = '/two'
      else session.mode = 'read-only'
      release()
      assert.deepEqual(waiting, { checks: 2, reads: 0 })
      assert.equal((await compact).ok, true)
      const result = await purge
      assert.equal(result.ok, false)
      assert.equal(result.code, code)
      assert.equal(result.commitState, 'not_applied')
      if (code === 'workspace_changed') assert.equal(result.message, workspaceChanged)
      assert.equal(checks, 3)
      assert.equal(writes, 0)
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

test('/mindmap 渐进式 Skill 目录、<=450 字符描述门禁、atlas_guide 按需手册与示例公式可解析', async () => {
  const {
    mindmapSkillName,
    mindmapDescription,
    mindmapWhenToUse,
    mindmapAuthoring,
    mindmapGuides,
    externalMindmapInstructions,
    readAuthoringGuides,
  } = await import('../../src/server/prompts/authoring.ts')
  const { GUIDE_TOPICS } = await import('../../src/shared/authoring-policy.ts')
  const { parseAtlasDsl } = await import('../../src/shared/dsl.ts')
  const { inlineFormulaSpans } = await import('../../src/shared/note-markdown.ts')
  const { mathMarkup } = await import('../../src/shared/note-math.ts')

  assert.equal(mindmapSkillName, 'mindmap')
  assert.ok(mindmapDescription.length > 0 && mindmapDescription.length <= 450, `description 长度=${mindmapDescription.length}`)
  const head220 = mindmapDescription.slice(0, 220)
  for (const kw of ['创建', '读取', '演进', '修改', 'LaTeX', '图表', '知识体系', '论文', '架构', '流程', '对比选型']) {
    assert.ok(head220.includes(kw), `前 220 字符缺少关键词：${kw}`)
  }
  assert.ok(mindmapWhenToUse && mindmapWhenToUse.includes('思维导图') && mindmapWhenToUse.includes('引用'))

  // 路由入口精简且严格指向 atlas_guide，不含可能误导模型查磁盘的相对手册链接
  assert.ok(mindmapAuthoring.length < 1200, `路由入口应保持精简，当前 ${mindmapAuthoring.length} 字`)
  for (const token of ['atlas_guide', 'create', 'edit', 'plots']) {
    assert.ok(mindmapAuthoring.includes(token), `路由 SKILL.md 缺少路由标识：${token}`)
  }
  assert.doesNotMatch(mindmapAuthoring, /\.\/references\/|references\/(?:create|edit|plots)\.md/)
  assert.doesNotMatch(mindmapGuides.edit.content, /\.\/create\.md|references\/create\.md/)
  assert.doesNotMatch(mindmapGuides.create.content, /\.\/plots\.md|references\/plots\.md/)
  assert.match(mindmapGuides.edit.content, /视图 <viewId>/)

  // MCP initialize.instructions 仅作极短路由提示，绝不再注入全量创作细则
  assert.ok(externalMindmapInstructions.length <= 300, `MCP instructions 应 <= 300 字符，当前=${externalMindmapInstructions.length}`)
  assert.match(externalMindmapInstructions, /atlas_guide/)
  assert.equal(externalMindmapInstructions.includes('## Step 1'), false)

  // readAuthoringGuides 按需读取且自动去重保序
  const multi = readAuthoringGuides(['create', 'plots', 'create'])
  assert.equal(multi.status, 'success')
  assert.deepEqual(multi.topics, ['create', 'plots'])
  assert.equal(multi.guides.length, 2)
  assert.deepEqual(Object.keys(mindmapGuides).sort(), [...GUIDE_TOPICS].sort())

  // 关键规则在各分主题手册中完整覆盖（create.md 已撤除旧竖线绕行补丁，直接使用原生 $|x|$ 与 $\|w\|_2^2$）
  for (const rule of ['黑盒与白盒分工', '-> sub:', '- @<nodeId>', '236px', 'notesDir', 'P0', 'indented_dsh_plot', 'invalid_katex_syntax']) {
    assert.ok(mindmapGuides.create.content.includes(rule), `create.md 缺少关键约束：${rule}`)
  }
  assert.equal(mindmapGuides.create.content.includes('\\lvert'), false, 'create.md 不应再保留旧竖线解析 Bug 的 \\lvert 绕行说明')
  assert.equal(mindmapGuides.create.content.includes('\\lVert'), false, 'create.md 不应再保留旧竖线解析 Bug 的 \\lVert 绕行说明')
  assert.ok(mindmapGuides.create.content.includes('$\\|w\\|_2^2$'), 'create.md 示例应直接演示原生 $\\|w\\|_2^2$')
  assert.ok(mindmapGuides.create.content.includes('$|x|$'), 'create.md 示例应直接演示原生 $|x|$')
  for (const rule of ['expectedFingerprint', 'viewIds', 'removeNoteIds', 'insertNote', 'preview_required', 'previewToken', 'incompleteCreates', 'create_discarded']) {
    assert.ok(mindmapGuides.edit.content.includes(rule), `edit.md 缺少关键约束：${rule}`)
  }
  for (const rule of ['dsh-plot', 'dsh-svg', '--atlas-ink', 'viewBox', 'function', 'bar', 'line', 'area', 'scatter', 'pie', 'donut']) {
    assert.ok(mindmapGuides.plots.content.includes(rule), `plots.md 缺少关键约束：${rule}`)
  }

  // create.md 中的完整 DSL 示例可直接解析（含数学与行内代码竖线）且行内公式合法
  const exampleMatch = /```markdown\n([\s\S]*?)\n```/.exec(mindmapGuides.create.content)
  assert.ok(exampleMatch, 'create.md 应包含完整 DSL 示例')
  const parsed = parseAtlasDsl(exampleMatch[1], { requireBoundSubgraphs: true })
  assert.equal(parsed.content.views.length, 2)
  assert.equal(parsed.content.nodes.find(n => n.id === 'item-1')?.title, '范数 $\\|w\\|_2^2$ 与 $|x|$')
  let checkedFormulas = 0
  for (const node of parsed.content.nodes) {
    for (const field of [node.title, node.summary]) {
      for (const span of inlineFormulaSpans(field)) {
        checkedFormulas++
        assert.notEqual(mathMarkup(span.token.tex, false), null, `示例公式不可解析: ${span.token.source}`)
      }
    }
  }
  assert.ok(checkedFormulas >= 3, `示例应包含规范行内公式，当前检出 ${checkedFormulas} 个`)
})

test('专题C #6: DSH 与 MCP 7 工具 Schema 由单一 Zod 源编译，零 $defs/$ref/oneOf/anyOf/const 且体积 < 2 KB', async () => {
  const { z } = await import('zod')
  const { ATLAS_TOOLS } = await import('../../src/server/tools/engine.ts')
  const { compileDshParameterSchema, compileMcpInputSchema } = await import('../../src/server/tools/schemas.ts')
  const { zodToMcpInputSchema } = await import('../../src/mcp/schema.ts')

  assert.equal(ATLAS_TOOLS.length, 7)
  for (const tool of ATLAS_TOOLS) {
    const dshSpec = compileDshParameterSchema(tool.schema)
    const mcpSpec = compileMcpInputSchema(tool.schema)
    assert.deepEqual(zodToMcpInputSchema(tool.schema), mcpSpec)

    const dshRaw = JSON.stringify(dshSpec)
    const mcpRaw = JSON.stringify(mcpSpec)
    for (const forbidden of ['"$defs"', '"$ref"', '"oneOf"', '"anyOf"', '"const"', '"$schema"']) {
      assert.equal(dshRaw.includes(forbidden), false, `DSH ${tool.name} schema 不应包含 ${forbidden}`)
      assert.equal(mcpRaw.includes(forbidden), false, `MCP ${tool.name} schema 不应包含 ${forbidden}`)
    }
    assert.ok(mcpRaw.length < 2048, `MCP ${tool.name} schema 应 < 2 KB，实际 ${mcpRaw.length}B`)

    const dshKeys = Object.keys(dshSpec).sort()
    const mcpKeys = Object.keys(mcpSpec.properties ?? {}).sort()
    assert.deepEqual(dshKeys, mcpKeys, `${tool.name} DSH 与 MCP 顶层参数集合必须完全一致`)

    const dshRequired = Object.entries(dshSpec)
      .filter(([, def]) => Boolean((def as { required?: boolean }).required))
      .map(([k]) => k)
      .sort()
    const mcpRequired = [...(mcpSpec.required ?? [])].sort()
    assert.deepEqual(dshRequired, mcpRequired, `${tool.name} DSH 与 MCP 必填参数集合必须完全一致`)
  }

  // 动态合成 Zod Schema 证明无任何手抄静态表
  const dynamicSchema = z.strictObject({
    probeField: z.string().min(1).describe('动态验证字段'),
    mode: z.enum(['fast', 'full']).optional(),
  })
  const dynDsh = compileDshParameterSchema(dynamicSchema)
  const dynMcp = zodToMcpInputSchema(dynamicSchema)
  assert.deepEqual(Object.keys(dynDsh).sort(), ['mode', 'probeField'])
  assert.deepEqual(Object.keys(dynMcp.properties ?? {}).sort(), ['mode', 'probeField'])
  assert.deepEqual(dynMcp.required, ['probeField'])
  assert.equal((dynDsh.probeField as { description?: string }).description, '动态验证字段')
  assert.equal((dynMcp.properties!.probeField as { description?: string }).description, '动态验证字段')
})
