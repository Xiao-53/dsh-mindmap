import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { createNodeStorage } from '../../src/mcp/node-storage.ts'
import { zodToMcpInputSchema } from '../../src/mcp/schema.ts'
import { createHostFiles, readSnapshot } from '../../src/server/map-files.ts'
import { ATLAS_TOOLS } from '../../src/server/tools/engine.ts'
import { compileDshParameterSchema } from '../../src/server/tools/schemas.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const MCP_ENTRY = join(REPO_ROOT, 'scripts', 'mcp-server.mjs')

class McpTestClient {
  readonly proc: ChildProcessWithoutNullStreams
  private nextId = 1
  private buffer = ''
  private stderr = ''
  private pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>()
  private onServerRequest?: (req: any) => unknown

  constructor(args: string[], options?: { cwd?: string; onServerRequest?: (req: any) => unknown }) {
    this.onServerRequest = options?.onServerRequest
    this.proc = spawn(process.execPath, [MCP_ENTRY, ...args], {
      cwd: options?.cwd ?? REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stderr.setEncoding('utf8')
    this.proc.stderr.on('data', chunk => {
      this.stderr += chunk
    })
    this.proc.stdout.on('data', chunk => {
      this.buffer += chunk
      let idx = this.buffer.indexOf('\n')
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (line) this.handleLine(line)
        idx = this.buffer.indexOf('\n')
      }
    })
    this.proc.on('exit', code => {
      for (const p of this.pending.values()) {
        p.reject(new Error(`MCP 进程提前退出 (code=${code}): ${this.stderr}`))
      }
      this.pending.clear()
    })
  }

  private handleLine(line: string) {
    const msg = JSON.parse(line)
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      const result = this.onServerRequest ? this.onServerRequest(msg) : {}
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
      return
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      p.resolve(msg)
    }
  }

  request(method: string, params?: Record<string, unknown>): Promise<any> {
    const id = this.nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new Error(`请求超时: ${method}; stderr=${this.stderr}`))
      }, 15000)
      this.pending.set(id, {
        resolve: msg => {
          clearTimeout(timer)
          resolvePromise(msg)
        },
        reject: err => {
          clearTimeout(timer)
          rejectPromise(err)
        },
      })
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`)
    })
  }

  notify(method: string, params?: Record<string, unknown>) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`)
  }

  async callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await this.request('tools/call', { name, arguments: args })
    assert.ok(res.result, `tools/call 缺少 result: ${JSON.stringify(res)}`)
    const text = res.result.content?.[0]?.text
    assert.equal(typeof text, 'string')
    return { isError: Boolean(res.result.isError), payload: JSON.parse(text) }
  }

  async close() {
    this.proc.stdin.end()
    await new Promise<void>(resolvePromise => {
      const timer = setTimeout(() => {
        this.proc.kill()
        resolvePromise()
      }, 3000)
      this.proc.once('exit', () => {
        clearTimeout(timer)
        resolvePromise()
      })
    })
  }
}

test('Node 存储安全边界：越界路径、Junction 逃逸、原子锁冲突、CAS 版本冲突与旧版 library 兼容', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-ws-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-mcp-outside-'))
  try {
    await writeFile(join(outside, 'secret.md'), 'outside secret')
    const mapDir = join(workspace, 'dsh-knowledge-maps', 'map-sec')
    await mkdir(join(mapDir, 'notes'), { recursive: true })
    await symlink(outside, join(mapDir, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')

    const storage = createNodeStorage(workspace)

    await assert.rejects(
      storage.port.read('dsh-knowledge-maps/map-sec/../../outside.md', 'map-sec'),
      { code: 'path_outside_map' },
    )
    await assert.rejects(
      storage.port.read('dsh-knowledge-maps/map-sec/escape-dir/secret.md', 'map-sec'),
      { code: 'path_outside_map' },
    )

    const txPort = storage.transactionPort('map-sec')
    const v1 = await txPort.put('.transactions/active.json', '{"owner":"a"}', null)
    assert.equal(typeof v1, 'string')
    await assert.rejects(txPort.put('.transactions/active.json', '{"owner":"b"}', null), { code: 'version_conflict' })
    const activeAbs = join(mapDir, '.transactions', 'active.json')
    await writeFile(activeAbs, '{"owner":"external-modified"}')
    await assert.rejects(txPort.put('.transactions/active.json', '{"owner":"a2"}', v1), { code: 'version_conflict' })
    const latest = await txPort.read('.transactions/active.json')
    assert.ok(latest)
    await txPort.remove('.transactions/active.json', latest.version)
    assert.equal(await txPort.read('.transactions/active.json'), null)

    await writeFile(
      join(workspace, 'dsh-knowledge-maps', 'library.json'),
      JSON.stringify({
        schemaVersion: 1,
        folders: [{ id: 'f1', title: '学习', parentId: null }],
        mapFolders: { 'map-sec': 'f1', 'missing-folder-map': 'nonexistent' },
        rootMapOrder: ['map-sec', 'map-sec'],
      }),
    )
    const lib = await storage.readLibrary()
    assert.equal(lib.legacyMigrated, true)
    assert.deepEqual(lib.data.mapFolders, { 'map-sec': 'f1' })
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('Stdio MCP Server：统一 7 工具极简 Schema、atlas_guide 按需读手册、dsl 自动建草稿、报错重试、notesDir 保护、删除预览与 DSH 双向兼容', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-e2e-'))
  const client = new McpTestClient(['--workspace', workspace])
  try {
    // 1. initialize / ping / tools/list / prompts/list / prompts/get
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal(init.result.serverInfo.name, 'dsh-mindmap')
    assert.match(init.result.instructions, /atlas_guide/)
    assert.ok(init.result.instructions.length <= 300)
    client.notify('notifications/initialized')

    assert.deepEqual((await client.request('ping')).result, {})

    const toolsList = await client.request('tools/list')
    const names = toolsList.result.tools.map((t: any) => t.name).sort()
    assert.deepEqual(names, [
      'atlas_apply',
      'atlas_cleanup_create',
      'atlas_create',
      'atlas_guide',
      'atlas_list',
      'atlas_preview',
      'atlas_read',
    ])
    const toolByName = new Map(ATLAS_TOOLS.map((t) => [t.name, t]))
    for (const tool of toolsList.result.tools) {
      assert.equal(tool.inputSchema.type, 'object')
      assert.equal(tool.inputSchema.$defs, undefined)
      assert.equal(tool.inputSchema.$schema, undefined)
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean')
      const rawSchema = JSON.stringify(tool.inputSchema)
      assert.equal(rawSchema.includes('"anyOf"'), false, `${tool.name} 不应含 anyOf`)
      assert.equal(rawSchema.includes('"oneOf"'), false, `${tool.name} 不应含 oneOf`)
      assert.equal(rawSchema.includes('"const"'), false, `${tool.name} 不应含 const`)
      assert.equal(rawSchema.includes('"$ref"'), false, `${tool.name} 不应含 $ref`)
      assert.ok(rawSchema.length < 2048, `${tool.name} schema 应 < 2 KB，实际 ${rawSchema.length}B`)
      // 验证与单一 Zod 源及 DSH ParameterSchemaSpec 编译输出完全同源
      const def = toolByName.get(tool.name)
      assert.ok(def)
      assert.deepEqual(tool.inputSchema, zodToMcpInputSchema(def.schema))
      const dshSpec = compileDshParameterSchema(def.schema)
      assert.deepEqual(Object.keys(dshSpec).sort(), Object.keys(tool.inputSchema.properties ?? {}).sort())
      const dshRaw = JSON.stringify(dshSpec)
      assert.equal(dshRaw.includes('"$defs"'), false)
      assert.equal(dshRaw.includes('"oneOf"'), false)
      assert.equal(dshRaw.includes('"anyOf"'), false)
    }

    const guideRes = await client.callTool('atlas_guide', { topics: ['create', 'plots'] })
    assert.equal(guideRes.isError, false)
    assert.equal(guideRes.payload.status, 'success')
    assert.deepEqual(guideRes.payload.topics, ['create', 'plots'])
    assert.match(guideRes.payload.guides[0].content, /黑盒与白盒分工/)
    assert.match(guideRes.payload.guides[1].content, /dsh-plot/)

    const promptsList = await client.request('prompts/list')
    assert.equal(promptsList.result.prompts[0].name, 'mindmap')
    const promptGet = await client.request('prompts/get', {
      name: 'mindmap',
      arguments: { task: '整理缓存架构图' },
    })
    assert.match(promptGet.result.messages[0].content.text, /整理缓存架构图/)
    assert.match(promptGet.result.messages[0].content.text, /atlas_guide/)

    // 2. 故意传含语法错误的 dsl -> 自动保存 .drafts/YYYYMMDD-<主题>/map.atlas.md 并返回 draftFile，正式目录零写入
    const brokenDsl = [
      '# 外部 Agent 创建导图',
      '',
      '## view overview | 总览',
      '- node-item-1 [layers, blue] 节点 1 -> sub:sub-1 | 负责步骤 1 的输入校验与结果输出',
      '### edges',
      '- node-item-1 -> ghost-node',
    ].join('\n')
    const failedCreate = await client.callTool('atlas_create', {
      operationId: 'mcp-create-001',
      dsl: brokenDsl,
    })
    assert.equal(failedCreate.isError, true)
    assert.equal(failedCreate.payload.status, 'invalid_data')
    assert.ok(failedCreate.payload.draftFile.startsWith('dsh-knowledge-maps/.drafts/'))
    assert.ok(failedCreate.payload.notesDir.endsWith('/notes'))
    assert.equal((await client.callTool('atlas_list', {})).payload.maps.length, 0)

    // 3. 局部修复 draftFile 为 12 节点 + 3 层子图（overview -> sub-1 -> sub-2），并在 notesDir 写入原生 Markdown + dsh-plot
    const fullDsl = [
      '# 外部 Agent 创建导图',
      '',
      '## view overview | 总览',
      ...Array.from({ length: 10 }, (_, i) =>
        i === 0
          ? `- node-item-1 [layers, blue] 节点 1 -> sub:sub-1 | 负责步骤 1 的输入校验与结果输出`
          : `- node-item-${i + 1} [layers, blue] 节点 ${i + 1} | 负责步骤 ${i + 1} 的输入校验与结果输出`,
      ),
      '### edges',
      '- [r1] node-item-1 -> node-item-2',
      '',
      '## view sub-1 | 二级子图',
      '- node-item-11 [book, sage] 节点 11 -> sub:sub-2 | 承接一级模块内部拆解',
      '- @node-item-2',
      '### edges',
      '- node-item-2 ..> node-item-11 : 跨层引用',
      '',
      '## view sub-2 | 三级子图',
      '- node-item-12 [target, gold] 节点 12 | 三级子图细粒度步骤',
    ].join('\n')
    await writeFile(join(workspace, failedCreate.payload.draftFile), fullDsl, 'utf8')
    const notesAbs = join(workspace, failedCreate.payload.notesDir)
    await writeFile(
      join(notesAbs, 'node-item-1.md'),
      '## 吞吐指标\n\n$$y = \\frac{\\alpha x}{1+(\\alpha-1)x}$$\n\n```dsh-plot\n{"version":1,"id":"throughput","kind":"bar","categories":["Q1","Q2"],"series":[{"label":"吞吐","unit":"qps","values":[120,240]}]}\n```\n',
      'utf8',
    )
    for (let i = 2; i <= 12; i++) {
      await writeFile(join(notesAbs, `node-item-${i}.md`), `节点 ${i} 详细说明`, 'utf8')
    }

    // 使用同一 operationId + 修复后的 dslFile + notesDir 重试创建成功
    const created = await client.callTool('atlas_create', {
      operationId: 'mcp-create-001',
      dslFile: failedCreate.payload.draftFile,
      notesDir: failedCreate.payload.notesDir,
    })
    assert.equal(created.isError, false, JSON.stringify(created.payload))
    assert.equal(created.payload.status, 'success')
    const mapId = created.payload.mapId

    // 4. atlas_list 过滤 .drafts/；atlas_read 返回紧凑 dsl、分页 notes 与 suggestedDraftDir
    const listed = await client.callTool('atlas_list', {})
    assert.equal(listed.isError, false)
    assert.deepEqual(listed.payload.maps, [{ id: mapId, title: '外部 Agent 创建导图' }])
    assert.equal(listed.payload.diagnostics.length, 0)

    const page1 = await client.callTool('atlas_read', { mapId })
    assert.equal(page1.isError, false, JSON.stringify(page1.payload))
    assert.equal(page1.payload.map, undefined)
    assert.match(page1.payload.dsl, /## view sub-2 \| 三级子图 \(parent: sub-1, center: node-item-11\)/)
    assert.equal(Object.keys(page1.payload.notes).length, 10)
    assert.equal(page1.payload.notesTotal, 12)
    assert.ok(page1.payload.nextCursor)
    assert.ok(page1.payload.suggestedDraftDir.startsWith('dsh-knowledge-maps/.drafts/'))

    const page2 = await client.callTool('atlas_read', { mapId, cursor: page1.payload.nextCursor })
    assert.equal(page2.isError, false)
    assert.equal(Object.keys(page2.payload.notes).length, 2)
    assert.equal(page2.payload.nextCursor, null)

    // 5. 校验路径越界与随机乱码子目录名拒绝、空 .md 文件拒绝
    const outsideReject = await client.callTool('atlas_create', {
      operationId: 'bad-outside',
      dslFile: 'map.atlas.md',
    })
    assert.equal(outsideReject.isError, true)
    assert.equal(outsideReject.payload.status, 'path_outside_map')

    const randomSubdir = 'dsh-knowledge-maps/.drafts/20261129-a1b2c3d4e5f6'
    await mkdir(join(workspace, randomSubdir), { recursive: true })
    await writeFile(join(workspace, randomSubdir, 'map.atlas.md'), fullDsl, 'utf8')
    const randomReject = await client.callTool('atlas_create', {
      operationId: 'bad-random-dir',
      dslFile: `${randomSubdir}/map.atlas.md`,
    })
    assert.equal(randomReject.isError, true)
    assert.equal(randomReject.payload.status, 'invalid_data')

    const emptyNotesDir = `${page1.payload.suggestedDraftDir}/notes`
    await mkdir(join(workspace, emptyNotesDir), { recursive: true })
    await writeFile(join(workspace, emptyNotesDir, 'node-item-2.md'), '   \n', 'utf8')
    const emptyReject = await client.callTool('atlas_apply', {
      mapId,
      operationId: 'empty-note-op',
      expectedFingerprint: page1.payload.fingerprint,
      notesDir: emptyNotesDir,
    })
    assert.equal(emptyReject.isError, true)
    assert.equal(emptyReject.payload.status, 'invalid_data')

    // 6. 普通 DSL 更新（改标题）与同 operationId 幂等重放
    const updatedDsl = page1.payload.dsl.replace('# 外部 Agent 创建导图', '# 外部 Agent 更新标题')
    const applyArgs = {
      mapId,
      operationId: 'mcp-apply-001',
      expectedFingerprint: page1.payload.fingerprint,
      dsl: updatedDsl,
    }
    const applied = await client.callTool('atlas_apply', applyArgs)
    assert.equal(applied.isError, false, JSON.stringify(applied.payload))
    const replayed = await client.callTool('atlas_apply', applyArgs)
    assert.equal(replayed.isError, false)
    assert.deepEqual(replayed.payload, applied.payload)

    // 7. 删除节点 + removeNoteIds：先 preview_required（返 draftFile）-> atlas_preview(dslFile) -> atlas_apply(dslFile, previewToken)
    const deletedDsl = updatedDsl
      .replace('- node-item-12 [target, gold] 节点 12 | 三级子图细粒度步骤\n', '')
    const blocked = await client.callTool('atlas_apply', {
      mapId,
      operationId: 'mcp-del-001',
      expectedFingerprint: applied.payload.fingerprint,
      dsl: deletedDsl,
      removeNoteIds: ['node-item-2'],
    })
    assert.equal(blocked.isError, true)
    assert.equal(blocked.payload.status, 'preview_required')
    assert.ok(blocked.payload.draftFile.startsWith('dsh-knowledge-maps/.drafts/'))
    assert.ok(typeof blocked.payload.previewToken === 'string' && blocked.payload.previewToken.length > 0)
    assert.ok(Array.isArray(blocked.payload.removals) && blocked.payload.removals.some((r: string) => r.includes('node-item-12')))

    const preview = await client.callTool('atlas_preview', {
      mapId,
      expectedFingerprint: applied.payload.fingerprint,
      dslFile: blocked.payload.draftFile,
      removeNoteIds: ['node-item-2'],
    })
    assert.equal(preview.isError, false, JSON.stringify(preview.payload))
    assert.equal(preview.payload.status, 'preview')
    assert.ok(preview.payload.removals.some((r: string) => r.includes('node-item-12')))
    assert.ok(preview.payload.removals.some((r: string) => r.includes('笔记 node-item-2')))

    const deleted = await client.callTool('atlas_apply', {
      mapId,
      operationId: 'mcp-del-002',
      expectedFingerprint: applied.payload.fingerprint,
      dslFile: blocked.payload.draftFile,
      removeNoteIds: ['node-item-2'],
      previewToken: preview.payload.previewToken,
    })
    assert.equal(deleted.isError, false, JSON.stringify(deleted.payload))
    assert.equal(deleted.payload.status, 'success')

    // 8. 与 DSH 原生 LocalFileSystem + createHostFiles + readSnapshot 双向兼容实测
    const ctx = new Context()
    new LocalFileSystem(ctx, { cwd: workspace, diffBasisMaxBytes: 1048576 })
    new WorkspaceFiles(ctx, {
      maxBytes: 2097152,
      maxFileBytes: 33554432,
      maxLines: 5000,
      maxEntries: 2000,
      search: {
        maxResults: 512,
        maxEntries: 100000,
        graceMs: 3000,
        timeoutMs: 30000,
        stderrMaxBytes: 65536,
      },
    })
    const dshPort = createHostFiles(
      ctx,
      { workspaceRoot: workspace, sessionId: 'dsh-compat' as any },
      new AbortController().signal,
    )
    assert.equal((await dshPort.list()).includes('.drafts'), false)
    const dshSnap = await readSnapshot(dshPort, mapId)
    assert.equal(dshSnap.map.title, '外部 Agent 更新标题')
    assert.equal(dshSnap.map.nodes.length, 11)
    assert.match(dshSnap.notes['node-item-1'], /throughput/)
    assert.equal(dshSnap.notes['node-item-2'], '')
    assert.ok(dshSnap.writable)
    const rawMap = JSON.parse(await readFile(join(workspace, 'dsh-knowledge-maps', mapId, 'map.json'), 'utf8'))
    assert.equal(rawMap.id, mapId)
  } finally {
    await client.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Stdio MCP Server：--readonly 零草稿目录保护、roots/list 自动绑定与 cwd 回退', async () => {
  const rootsWorkspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-roots-'))
  const cwdWorkspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-cwd-'))
  const simpleDsl = '# 绑定测试\n\n## view root | 总览\n- a [check, blue] 起点 | 测试起点节点\n'

  // 1. --readonly 拦截写入，且不得创建 .drafts/ 目录
  const roClient = new McpTestClient(['--workspace', cwdWorkspace, '--readonly'])
  try {
    await roClient.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    roClient.notify('notifications/initialized')
    const denied = await roClient.callTool('atlas_create', {
      operationId: 'ro-create-1',
      dsl: simpleDsl,
    })
    assert.equal(denied.isError, true)
    assert.equal(denied.payload.status, 'permission_denied')
    await assert.rejects(access(join(cwdWorkspace, 'dsh-knowledge-maps', '.drafts')))
  } finally {
    await roClient.close()
  }

  // 2. 未传 --workspace 时优先使用客户端 roots/list
  let rootsRequested = false
  const rootsClient = new McpTestClient([], {
    cwd: cwdWorkspace,
    onServerRequest: req => {
      if (req.method === 'roots/list') {
        rootsRequested = true
        return { roots: [{ uri: pathToFileURL(rootsWorkspace).href, name: 'session-root' }] }
      }
      return {}
    },
  })
  try {
    await rootsClient.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: true } },
    })
    rootsClient.notify('notifications/initialized')
    const created = await rootsClient.callTool('atlas_create', {
      operationId: 'roots-create-1',
      dsl: simpleDsl,
    })
    assert.equal(rootsRequested, true)
    assert.equal(created.isError, false, JSON.stringify(created.payload))
    const saved = JSON.parse(
      await readFile(join(rootsWorkspace, 'dsh-knowledge-maps', created.payload.mapId, 'map.json'), 'utf8'),
    )
    assert.equal(saved.title, '绑定测试')
  } finally {
    await rootsClient.close()
  }

  // 3. 回退子进程 cwd
  const cwdClient = new McpTestClient([], { cwd: cwdWorkspace })
  try {
    await cwdClient.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    cwdClient.notify('notifications/initialized')
    const created = await cwdClient.callTool('atlas_create', {
      operationId: 'cwd-create-1',
      dsl: simpleDsl,
    })
    assert.equal(created.isError, false, JSON.stringify(created.payload))
    const saved = JSON.parse(
      await readFile(join(cwdWorkspace, 'dsh-knowledge-maps', created.payload.mapId, 'map.json'), 'utf8'),
    )
    assert.equal(saved.title, '绑定测试')
  } finally {
    await cwdClient.close()
    await rm(rootsWorkspace, { recursive: true, force: true })
    await rm(cwdWorkspace, { recursive: true, force: true })
  }
})

test('Stdio MCP Server：旧格式导图无感只读读取与 atlas_apply 默认静默升级（保留手动坐标与损坏旧图块）', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-legacy-'))
  const client = new McpTestClient(['--workspace', workspace])
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    client.notify('notifications/initialized')

    const legacyMapId = 'legacy-old-map'
    const legacyDir = join(workspace, 'dsh-knowledge-maps', legacyMapId)
    await mkdir(join(legacyDir, 'notes'), { recursive: true })
    await writeFile(
      join(legacyDir, 'map.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: legacyMapId,
          title: '旧版传热导图',
          rootViewId: 'root',
          nodes: [
            { id: 'cond', title: '热传导', summary: '傅里叶定律描述导热通量', category: 'blue', icon: 'formula', notePath: 'notes/cond.md' },
            { id: 'conv', title: '对流传热', summary: '牛顿冷却定律与努塞尔准数', category: 'sage', icon: 'layers', notePath: 'notes/conv.md' },
          ],
          views: [
            {
              id: 'root',
              title: '传热总览',
              parentViewId: null,
              groups: [{ id: 'g1', title: '传热方式', number: '1', category: 'blue' }],
              occurrences: [
                { nodeId: 'cond', groupId: 'g1' },
                { nodeId: 'conv', groupId: 'g1' },
              ],
              relationIds: ['custom-rel-1'],
            },
          ],
          relations: [{ id: 'custom-rel-1', fromNodeId: 'cond', toNodeId: 'conv', type: 'dependency' }],
        },
        null,
        2,
      ),
      'utf8',
    )
    const rawOldLayout = JSON.stringify(
      {
        schemaVersion: 1,
        mapId: legacyMapId,
        views: [
          {
            viewId: 'root',
            nodes: [
              { nodeId: 'cond', x: 123, y: 234, width: 220, manual: true },
              { nodeId: 'conv', x: 420, y: 234, width: 220, manual: false },
            ],
            groups: [{ groupId: 'g1', x: 80, y: 180, width: 600, height: 200 }],
          },
        ],
      },
      null,
      2,
    )
    await writeFile(join(legacyDir, 'layout.json'), rawOldLayout, 'utf8')
    await writeFile(
      join(legacyDir, 'notes', 'cond.md'),
      [
        '## 傅里叶定律',
        '',
        '```dsh-plot',
        '{"id":"fourier","type":"function","expr":"-2*x","xRange":[0,5],"yRange":[-10,0]}',
        '```',
        '',
        '```dsh-plot',
        '{corrupt legacy json',
        '```',
      ].join('\n'),
      'utf8',
    )
    await writeFile(join(legacyDir, 'notes', 'conv.md'), '## 对流传热\n保留未修改节点的原始正文。', 'utf8')

    // 1. atlas_read 严格只读：不改写 layout.json，不建 .drafts/
    const legacyRead = await client.callTool('atlas_read', { mapId: legacyMapId })
    assert.equal(legacyRead.isError, false, JSON.stringify(legacyRead.payload))
    assert.match(legacyRead.payload.dsl, /# 旧版传热导图/)
    assert.equal(await readFile(join(legacyDir, 'layout.json'), 'utf8'), rawOldLayout)
    await assert.rejects(access(join(workspace, 'dsh-knowledge-maps', '.drafts')))

    // 2. 常规 atlas_apply（不传任何迁移开关）自动在同一次原子事务中静默升级！
    const editedDsl = [
      '# 旧版传热导图（已升级）',
      '',
      '## view root | 传热总览',
      '### group g1 | 1. 传热方式 [blue]',
      '- cond [formula, blue] 热传导 | 傅里叶定律描述导热通量',
      '- conv [layers, sage] 对流传热 -> sub:conv-sub | 牛顿冷却定律与努塞尔准数',
      '- rad [spark, gold] 热辐射 | 斯蒂芬-玻尔兹曼定律与黑体辐射',
      '### edges',
      '- cond -> conv',
      '- conv ..> rad : 高温并存',
      '',
      '## view conv-sub | 对流传热子图',
      '- nusselt [formula, sage] 努塞尔准数关联式 | 强制对流与自然对流经验公式',
    ].join('\n')

    const partialNotesDir = `${legacyRead.payload.suggestedDraftDir}/notes`
    await mkdir(join(workspace, partialNotesDir), { recursive: true })
    await writeFile(join(workspace, partialNotesDir, 'rad.md'), '## 热辐射\n$$E_b = \\sigma T^4$$', 'utf8')

    const upgraded = await client.callTool('atlas_apply', {
      mapId: legacyMapId,
      expectedFingerprint: legacyRead.payload.fingerprint,
      operationId: 'upgrade-legacy-001',
      dsl: editedDsl,
      notesDir: partialNotesDir,
    })
    assert.equal(upgraded.isError, false, JSON.stringify(upgraded.payload))

    // 验证：1) 关系 custom-rel-1 被智能复用未误删；2) layout 升为 v2 且 cond 手动坐标 (123,234) 零偏移；
    //       3) 合法旧 dsh-plot 升为 version:1；4) 损坏旧图块原样保留未阻断；5) 未提及 conv 正文完好保留
    const afterLegacy = await client.callTool('atlas_read', { mapId: legacyMapId })
    assert.equal(afterLegacy.isError, false)
    assert.equal(afterLegacy.payload.title, '旧版传热导图（已升级）')
    assert.match(afterLegacy.payload.dsl, /\[custom-rel-1\] cond -> conv/)
    assert.equal(afterLegacy.payload.notes.conv, '## 对流传热\n保留未修改节点的原始正文。')
    assert.match(afterLegacy.payload.notes.cond, /"version":1/)
    assert.match(afterLegacy.payload.notes.cond, /\{corrupt legacy json/)
    assert.match(afterLegacy.payload.notes.rad, /\\sigma T\^4/)
    const upgradedLayout = JSON.parse(await readFile(join(legacyDir, 'layout.json'), 'utf8'))
    assert.equal(upgradedLayout.schemaVersion, 2)
    const condPos = upgradedLayout.views.find((v: any) => v.viewId === 'root').nodes.find((n: any) => n.nodeId === 'cond')
    assert.equal(condPos.x, 123)
    assert.equal(condPos.y, 234)
    assert.equal(condPos.manual, true)
  } finally {
    await client.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Stdio MCP Server：透传新版 <=450 字符描述、同源 instructions 与工具层非阻塞 warnings/截断', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-017-'))
  const client = new McpTestClient(['--workspace', workspace])
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-017', version: '1.0.0' },
    })
    assert.match(init.result.instructions, /atlas_guide/)
    assert.ok(init.result.instructions.length <= 300)
    client.notify('notifications/initialized')

    const promptsList = await client.request('prompts/list')
    const mindmapPrompt = promptsList.result.prompts.find((p: any) => p.name === 'mindmap')
    assert.ok(mindmapPrompt)
    assert.ok(mindmapPrompt.description.length > 0 && mindmapPrompt.description.length <= 450)

    const promptGet = await client.request('prompts/get', {
      name: 'mindmap',
      arguments: { task: '对比架构方案' },
    })
    assert.match(promptGet.result.messages[0].content.text, /任务路由/)
    assert.match(promptGet.result.messages[0].content.text, /atlas_guide/)

    // --no-instructions 静音模式：initialize 不返回 instructions，且只读模式仍可调用 atlas_guide
    const silentClient = new McpTestClient(['--workspace', workspace, '--readonly', '--no-instructions'])
    try {
      const silentInit = await silentClient.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-silent', version: '1.0.0' },
      })
      assert.equal('instructions' in silentInit.result, false)
      silentClient.notify('notifications/initialized')
      const roGuide = await silentClient.callTool('atlas_guide', { topics: ['edit'] })
      assert.equal(roGuide.isError, false)
      assert.match(roGuide.payload.guides[0].content, /读取与修改已有导图手册/)
    } finally {
      await silentClient.close()
    }

    // 1. 合规调用省略 warnings 字段
    const clean = await client.callTool('atlas_create', {
      operationId: 'mcp-017-clean',
      dsl: [
        '# 合规图',
        '',
        '## view overview | 总览',
        '### group g1 | 1. 输入层 [blue]',
        '- n1 [book] 解析器 | 将原始文本解析为语法树并校验括号配对。',
        '- n2 [check] 校验器 | 执行图结构、引用与字段类型完整校验。',
        '### edges',
        '- n1 -> n2',
      ].join('\n'),
    })
    assert.equal(clean.isError, false)
    assert.equal('warnings' in clean.payload, false)

    // 2. 触发 P0 缩进图块与 P1 浅子图的非阻塞调用 + atlas_apply 修复后收敛
    const draftNotes = 'dsh-knowledge-maps/.drafts/20261201-mcp-warn/notes'
    await mkdir(join(workspace, draftNotes), { recursive: true })
    await writeFile(
      join(workspace, draftNotes, 'n1.md'),
      [
        '- 错误缩进：',
        '  ```dsh-plot',
        '  {"version":1,"id":"p1","kind":"function","series":[{"expression":"x^2"}]}',
        '  ```',
      ].join('\n'),
      'utf8',
    )
    const warned = await client.callTool('atlas_create', {
      operationId: 'mcp-017-warn',
      dsl: [
        '# 告警透传测试',
        '',
        '## view overview | 总览',
        '- n1 [layers] 入口 -> sub:sub1 | 负责接收外部输入并下钻子图流程。',
        '',
        '## view sub1 | 浅子图',
        '- s1 [book] 唯一子卡 | 仅有单节点的浅子图用于触发结构提醒。',
      ].join('\n'),
      notesDir: draftNotes,
    })
    assert.equal(warned.isError, false, JSON.stringify(warned.payload))
    assert.equal(warned.payload.status, 'success')
    assert.equal(warned.payload.warnings[0].code, 'indented_dsh_plot')
    assert.equal(warned.payload.warnings[0].severity, 'P0')
    assert.ok(warned.payload.warnings.some((w: any) => w.code === 'shallow_subgraph' && w.severity === 'P1'))

    // 修复缩进图块并用 notes_only 提交 -> P0 消失，零 P0/P1 误报
    const readAfter = await client.callTool('atlas_read', { mapId: warned.payload.mapId })
    await writeFile(
      join(workspace, draftNotes, 'n1.md'),
      [
        '## 入口说明',
        '',
        '```dsh-plot',
        '{"version":1,"id":"p1","kind":"function","series":[{"expression":"x^2"}]}',
        '```',
      ].join('\n'),
      'utf8',
    )
    const fixed = await client.callTool('atlas_apply', {
      mapId: warned.payload.mapId,
      expectedFingerprint: readAfter.payload.fingerprint,
      operationId: 'mcp-017-fix-p0',
      notesDir: draftNotes,
    })
    assert.equal(fixed.isError, false, JSON.stringify(fixed.payload))
    assert.equal('warnings' in fixed.payload, false)

    // 3. 超 12 条软告警经 MCP 返回截断结果与 warningsTruncated
    const huge = await client.callTool('atlas_create', {
      operationId: 'mcp-017-huge',
      dsl: [
        '# 超限透传',
        '',
        '## view overview | 总览',
        ...Array.from({ length: 16 }, (_, i) => `- n${i} [layers] 超长标题超过十六个汉字视觉宽度上限示例${i} -> sub:s${i} | 短`),
        ...Array.from({ length: 16 }, (_, i) => `\n## view s${i} | 子图${i}\n- c${i} [book] 子卡${i} | 浅子图`),
      ].join('\n'),
    })
    assert.equal(huge.isError, false)
    assert.equal(huge.payload.warnings.length, 12)
    assert.ok(typeof huge.payload.warningsTruncated === 'number' && huge.payload.warningsTruncated > 0)

    // 4. Stdio MCP 端到端：可选 operationId、视图级局部读写与两步删除确认（零 atlas_preview 往返）
    const autoCreated = await client.callTool('atlas_create', {
      dsl: [
        '# 局部读写 MCP 实测',
        '',
        '## view overview | 总览',
        '- root-a [layers, blue] 主干 A -> sub:sub-a | 含公式 $|x|$ 与 $\\|w\\|_2^2$',
        '- root-b [book, sage] 主干 B | 保持不动',
        '### edges',
        '- root-a -> root-b',
        '',
        '## view sub-a | 子图 A',
        '- leaf-1 [book, sage] 叶子 1 | 保留项',
        '- leaf-2 [book, sage] 叶子 2 | 待删项',
        '### edges',
        '- leaf-1 -> leaf-2',
      ].join('\n'),
    })
    assert.equal(autoCreated.isError, false, JSON.stringify(autoCreated.payload))
    assert.equal(autoCreated.payload.status, 'success')

    const partialRead = await client.callTool('atlas_read', {
      mapId: autoCreated.payload.mapId,
      viewIds: ['sub-a'],
    })
    assert.equal(partialRead.isError, false, JSON.stringify(partialRead.payload))
    assert.equal(partialRead.payload.dslScope, 'partial')
    assert.deepEqual(partialRead.payload.includedViewIds, ['sub-a'])
    assert.equal(partialRead.payload.dsl.includes('## view overview'), false)

    // 局部删掉 leaf-2 -> 首轮直接拿 previewToken -> 二轮直接 atlas_apply 落盘
    const partialDeleteDsl = [
      '## view sub-a | 子图 A',
      '- leaf-1 [book, sage] 叶子 1 | 保留项',
    ].join('\n')
    const needConfirm = await client.callTool('atlas_apply', {
      mapId: autoCreated.payload.mapId,
      expectedFingerprint: partialRead.payload.fingerprint,
      viewIds: ['sub-a'],
      dsl: partialDeleteDsl,
    })
    assert.equal(needConfirm.isError, true)
    assert.equal(needConfirm.payload.status, 'preview_required')
    assert.ok(needConfirm.payload.removals.includes('节点 leaf-2'))
    assert.ok(typeof needConfirm.payload.previewToken === 'string')

    const confirmed = await client.callTool('atlas_apply', {
      mapId: autoCreated.payload.mapId,
      expectedFingerprint: needConfirm.payload.expectedFingerprint,
      viewIds: ['sub-a'],
      dslFile: needConfirm.payload.draftFile,
      previewToken: needConfirm.payload.previewToken,
    })
    assert.equal(confirmed.isError, false, JSON.stringify(confirmed.payload))
    assert.equal(confirmed.payload.status, 'success')
    assert.equal(confirmed.payload.nodeCount, 3)

    const verifyFull = await client.callTool('atlas_read', { mapId: autoCreated.payload.mapId })
    assert.equal(verifyFull.isError, false)
    assert.equal(verifyFull.payload.dslScope, 'full')
    assert.match(verifyFull.payload.dsl, /root-b \[book, sage\] 主干 B/)
    assert.equal(verifyFull.payload.dsl.includes('leaf-2'), false)
  } finally {
    await client.close()
    await rm(workspace, { recursive: true, force: true })
  }
})
