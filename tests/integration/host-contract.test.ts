import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'
import { posix } from 'node:path'
import { sampleMap } from '../support/maps.ts'
import { requestMethod } from '../../src/shared/rpc.ts'
import manifest from '../../package.json' with { type: 'json' }
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
const { TYPERT } = await import(pathToFileURL(resolve('lib/typert.js')).href)
const plugin = await import(pathToFileURL(resolve('lib/index.js')).href)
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
    denied = true
    await assert.rejects(
      invoke('s1', { op: 'read', mapId: 'map-a' }),
      /access denied/,
    )
    const parsed = requestMethod
      .input({ strict: true })
      .create()
      .safeParse({ workspaceFileScopeId: 's1', payload: '{}', extra: true })
    assert.equal(parsed.success, false)
  } finally {
    await ctx.fiber.dispose()
  }
})


test('/mindmap 符合 017 分级约束、<=450 字符描述门禁、双通路同源及示例公式可解析', async () => {
  const {
    mindmapSkillName,
    mindmapDescription,
    mindmapWhenToUse,
    mindmapAuthoring,
    externalMindmapInstructions,
  } = await import('../../src/server/prompts/authoring.ts')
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

  const dshBreak = mindmapAuthoring.indexOf('\n\n')
  const mcpBreak = externalMindmapInstructions.indexOf('\n\n')
  assert.ok(dshBreak > 0 && mcpBreak > 0)
  assert.equal(externalMindmapInstructions.slice(mcpBreak), mindmapAuthoring.slice(dshBreak))
  assert.match(mindmapAuthoring.slice(dshBreak + 2), /^## 1\. /)

  for (const rule of [
    '## 1. 任务快速路由',
    '## 2. 先诊断再建模',
    '## 3. 跨题材强下限',
    '## 4. 视觉编码、行内公式、正文梯度与 `dsh-plot` 边界',
    '## 5. 正反微对照',
    '## 6. 轻量 Markdown DSL 语法与两步建图',
    '## 7. 局部修改、软告警分级处置与安全异常协议',
    '## 8. 提交前自检与交付反馈',
    '学科理论', '学术论文', '软件系统', '业务流程', '多方案对比选型', '反套壳硬禁令', '虚假先后依赖',
    '四组内在张力显式裁决', '236px', '91px', 'Sifting', '入度为 0', '独立入口', '唯一根节点', '编造 `dependency`',
    '核心职责', '失效约束', '触发条件', '分支判据', '可观察的检验标准',
    '不能假设模型知道侧栏当前打开或选中的对象', '已有子图优先扩展', '保存成功后插件自动刷新并打开目标图',
    '覆盖范围', '默认阅读起点', '不代表待核实事实已确认',
    '进入子图', 'area', 'scatter', 'donut', 'L1', 'L2', 'L3',
    '-> sub:', '.drafts/', 'notesDir', 'removeNoteIds', 'insertNote', 'preview_required',
    'incompleteCreates', 'create_discarded',
    '必须主动使用 LaTeX', '严禁在 `title`/`summary` 写块级语法', '\\lvert', '\\lVert', '\\mid',
    'P0', 'P1', 'P2', 'indented_dsh_plot', 'invalid_katex_syntax', '最多 1 轮', '尊重用户显式例外',
  ]) {
    assert.ok(mindmapAuthoring.includes(rule), `SKILL.md 缺少关键约束：${rule}`)
  }

  const exampleMatch = /```markdown\n([\s\S]*?)\n```/.exec(mindmapAuthoring)
  assert.ok(exampleMatch, 'SKILL.md 应包含完整 DSL 示例')
  const parsed = parseAtlasDsl(exampleMatch[1])
  assert.equal(parsed.content.views.length, 2)
  let checkedFormulas = 0
  for (const node of parsed.content.nodes) {
    for (const field of [node.title, node.summary]) {
      for (const span of inlineFormulaSpans(field)) {
        checkedFormulas++
        assert.notEqual(mathMarkup(span.token.tex, false), null, `示例公式不可解析: ${span.token.source}`)
      }
    }
  }
  assert.ok(checkedFormulas >= 6, `示例应包含规范行内公式，当前检出 ${checkedFormulas} 个`)
})
