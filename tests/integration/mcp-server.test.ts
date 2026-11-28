import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { createNodeStorage } from '../../src/mcp/node-storage.ts'
import { createHostFiles, readSnapshot } from '../../src/server/map-files.ts'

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

    // 1. 拒绝 .. 越界与 Junction 逃逸
    await assert.rejects(
      storage.port.read('dsh-knowledge-maps/map-sec/../../outside.md', 'map-sec'),
      { code: 'path_outside_map' },
    )
    await assert.rejects(
      storage.port.read('dsh-knowledge-maps/map-sec/escape-dir/secret.md', 'map-sec'),
      { code: 'path_outside_map' },
    )

    // 2. 原子锁 createIfAbsent ('wx') 与版本冲突 replaceIfVersion
    const txPort = storage.transactionPort('map-sec')
    const v1 = await txPort.put('.transactions/active.json', '{"owner":"a"}', null)
    assert.equal(typeof v1, 'string')
    await assert.rejects(
      txPort.put('.transactions/active.json', '{"owner":"b"}', null),
      { code: 'version_conflict' },
    )
    // 外部修改后旧版本写入应冲突
    const activeAbs = join(mapDir, '.transactions', 'active.json')
    await writeFile(activeAbs, '{"owner":"external-modified"}')
    await assert.rejects(
      txPort.put('.transactions/active.json', '{"owner":"a2"}', v1),
      { code: 'version_conflict' },
    )
    const latest = await txPort.read('.transactions/active.json')
    assert.ok(latest)
    await txPort.remove('.transactions/active.json', latest.version)
    assert.equal(await txPort.read('.transactions/active.json'), null)

    // 3. 兼容旧格式 library.json 自动迁移读取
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

test('Stdio MCP Server 端到端协议、6 工具全流程、删除预览、分页及与 DSH 双向兼容', async () => {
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
    assert.match(init.result.instructions, /dsh-plot/)
    assert.match(init.result.instructions, /atlas_create/)
    client.notify('notifications/initialized')

    const ping = await client.request('ping')
    assert.deepEqual(ping.result, {})

    const toolsList = await client.request('tools/list')
    const names = toolsList.result.tools.map((t: any) => t.name).sort()
    assert.deepEqual(names, [
      'atlas_apply',
      'atlas_cleanup_create',
      'atlas_create',
      'atlas_list',
      'atlas_preview',
      'atlas_read',
    ])
    for (const tool of toolsList.result.tools) {
      assert.equal(tool.inputSchema.type, 'object')
      assert.equal(tool.inputSchema.$defs, undefined)
      assert.equal(tool.inputSchema.$schema, undefined)
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean')
      const rawSchema = JSON.stringify(tool.inputSchema)
      assert.equal(rawSchema.includes('"anyOf"'), false, `${tool.name} 不应含 anyOf`)
      assert.equal(rawSchema.includes('"oneOf"'), false, `${tool.name} 不应含 oneOf`)
      assert.equal(rawSchema.includes('"const"'), false, `${tool.name} 不应含 const`)
      assert.ok(rawSchema.length < 5200, `${tool.name} schema 应足够紧凑 (${rawSchema.length}B)`)
    }

    const promptsList = await client.request('prompts/list')
    assert.equal(promptsList.result.prompts[0].name, 'mindmap')
    const promptGet = await client.request('prompts/get', {
      name: 'mindmap',
      arguments: { task: '整理缓存架构图' },
    })
    assert.match(promptGet.result.messages[0].content.text, /整理缓存架构图/)

    // 2. 创建含 12 个带短横线 ID 节点与原生 SVG dsh-plot 图表的导图（测试 noteEntries 数组 + 分页 + 图块校验）
    const nodes = Array.from({ length: 12 }, (_, i) => ({
      id: `node-item-${i + 1}`,
      title: `节点 ${i + 1}`,
      summary: `负责步骤 ${i + 1} 的输入校验与结果输出`,
      category: 'blue',
      icon: 'layers',
    }))
    const noteEntries = nodes.map((node, i) => ({
      nodeId: node.id,
      markdown:
        i === 0
          ? '## 吞吐指标\n\n```dsh-plot\n{"version":1,"id":"throughput","kind":"bar","categories":["Q1","Q2"],"series":[{"label":"吞吐","unit":"qps","values":[120,240]}]}\n```\n'
          : `节点 ${i + 1} 详细说明`,
    }))
    const dupEntries = await client.callTool('atlas_create', {
      operationId: 'mcp-create-dup',
      content: {
        title: '重复笔记拦截测试',
        rootViewId: 'overview',
        nodes: [nodes[0]],
        views: [{ id: 'overview', title: '总览', parentViewId: null, groups: [], occurrences: [{ nodeId: nodes[0].id }], relationIds: [] }],
        relations: [],
      },
      noteEntries: [noteEntries[0], noteEntries[0]],
    })
    assert.equal(dupEntries.isError, true)
    assert.equal(dupEntries.payload.status, 'invalid_data')

    const created = await client.callTool('atlas_create', {
      operationId: 'mcp-create-001',
      content: {
        title: '外部 Agent 创建导图',
        rootViewId: 'overview',
        nodes,
        views: [
          {
            id: 'overview',
            title: '总览',
            parentViewId: null,
            groups: [],
            occurrences: nodes.map(n => ({ nodeId: n.id })),
            relationIds: ['r1'],
          },
        ],
        relations: [{ id: 'r1', fromNodeId: 'node-item-1', toNodeId: 'node-item-2', type: 'dependency' }],
      },
      noteEntries,
    })
    assert.equal(created.isError, false, JSON.stringify(created.payload))
    assert.equal(created.payload.status, 'success')
    const mapId = created.payload.mapId

    // 3. atlas_list + atlas_read 分页
    const listed = await client.callTool('atlas_list', {})
    assert.equal(listed.isError, false)
    assert.deepEqual(listed.payload.maps, [{ id: mapId, title: '外部 Agent 创建导图' }])

    const page1 = await client.callTool('atlas_read', { mapId })
    assert.equal(page1.isError, false)
    assert.equal(Object.keys(page1.payload.notes).length, 10)
    assert.equal(page1.payload.notesTotal, 12)
    assert.ok(page1.payload.nextCursor)

    const page2 = await client.callTool('atlas_read', { mapId, cursor: page1.payload.nextCursor })
    assert.equal(page2.isError, false)
    assert.equal(Object.keys(page2.payload.notes).length, 2)
    assert.equal(page2.payload.nextCursor, null)

    // 4. atlas_apply 普通修改与同 operationId 幂等重放
    const applyArgs = {
      mapId,
      operationId: 'mcp-apply-001',
      expectedFingerprint: page1.payload.fingerprint,
      changes: [{ op: 'set_map_title', title: '外部 Agent 更新标题' }],
    }
    const applied = await client.callTool('atlas_apply', applyArgs)
    assert.equal(applied.isError, false, JSON.stringify(applied.payload))
    const replayed = await client.callTool('atlas_apply', applyArgs)
    assert.equal(replayed.isError, false)
    assert.deepEqual(replayed.payload, applied.payload)

    // 5. 删除变更：无预览拒绝 -> 预览 -> 带 previewToken 提交成功
    const deleteChanges = [{ op: 'delete_node', nodeId: 'node-item-12' }]
    const blocked = await client.callTool('atlas_apply', {
      mapId,
      operationId: 'mcp-del-001',
      expectedFingerprint: applied.payload.fingerprint,
      changes: deleteChanges,
    })
    assert.equal(blocked.isError, true)
    assert.equal(blocked.payload.status, 'preview_required')

    const preview = await client.callTool('atlas_preview', {
      mapId,
      expectedFingerprint: applied.payload.fingerprint,
      changes: deleteChanges,
    })
    assert.equal(preview.isError, false)
    assert.equal(preview.payload.status, 'preview')
    assert.ok(preview.payload.removals.length > 0)

    const deleted = await client.callTool('atlas_apply', {
      mapId,
      operationId: 'mcp-del-002',
      expectedFingerprint: applied.payload.fingerprint,
      changes: deleteChanges,
      previewToken: preview.payload.previewToken,
    })
    assert.equal(deleted.isError, false, JSON.stringify(deleted.payload))
    assert.equal(deleted.payload.status, 'success')

    // 6. 与 DSH 原生 LocalFileSystem + createHostFiles + readSnapshot 双向兼容实测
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
    const dshSnap = await readSnapshot(dshPort, mapId)
    assert.equal(dshSnap.map.title, '外部 Agent 更新标题')
    assert.equal(dshSnap.map.nodes.length, 11)
    assert.match(dshSnap.notes['node-item-1'], /throughput/)
    assert.ok(dshSnap.writable)
    // 确认落盘文件确实在 dsh-knowledge-maps/<mapId>/map.json
    const rawMap = JSON.parse(await readFile(join(workspace, 'dsh-knowledge-maps', mapId, 'map.json'), 'utf8'))
    assert.equal(rawMap.id, mapId)
  } finally {
    await client.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Stdio MCP Server：--readonly 只读保护、roots/list 自动绑定与 cwd 回退', async () => {
  const rootsWorkspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-roots-'))
  const cwdWorkspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-cwd-'))
  const content = {
    title: '绑定测试',
    rootViewId: 'root',
    nodes: [{ id: 'a', title: '起点', summary: '测试起点节点', category: 'blue', icon: 'check' }],
    views: [{ id: 'root', title: '总览', parentViewId: null, groups: [], occurrences: [{ nodeId: 'a' }], relationIds: [] }],
    relations: [],
  }

  // 1. --readonly 拦截写入
  const roClient = new McpTestClient(['--workspace', cwdWorkspace, '--readonly'])
  try {
    await roClient.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    roClient.notify('notifications/initialized')
    const denied = await roClient.callTool('atlas_create', {
      operationId: 'ro-create-1',
      content,
      notes: {},
    })
    assert.equal(denied.isError, true)
    assert.equal(denied.payload.status, 'permission_denied')
  } finally {
    await roClient.close()
  }

  // 2. 未传 --workspace 时优先使用客户端 roots/list 提供的目录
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
      content,
      notes: {},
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

  // 3. 未传 --workspace 且客户端不支持 roots 时回退子进程 cwd
  const cwdClient = new McpTestClient([], { cwd: cwdWorkspace })
  try {
    await cwdClient.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    cwdClient.notify('notifications/initialized')
    const created = await cwdClient.callTool('atlas_create', {
      operationId: 'cwd-create-1',
      content,
      notes: {},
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

test('Stdio MCP Server：文件优先工作流（payloadFile + notesDir + markdownFile）与多层子图下钻', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-file-first-'))
  const draftDir = await mkdtemp(join(tmpdir(), 'dsh-mcp-draft-'))
  const client = new McpTestClient(['--workspace', workspace])
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    client.notify('notifications/initialized')

    // 1. 准备 3 层嵌套子图（overview -> distillation -> tray-calc）+ 原生 Markdown 文件（免 JSON 转义）
    const notesDir = join(draftDir, 'notes')
    await mkdir(notesDir, { recursive: true })
    const rawLatexNote = [
      '## 相对挥发度与气液平衡',
      '',
      '$$y = \\frac{\\alpha x}{1 + (\\alpha - 1) x}$$',
      '',
      '```dsh-plot',
      '{"version":1,"id":"vle-curve","kind":"function","title":"y-x 平衡线","xRange":[0,1],"yRange":[0,1],"series":[{"label":"a=2.5","expression":"2.5*x/(1+1.5*x)"}]}',
      '```',
      '',
    ].join('\n')
    await writeFile(join(notesDir, 'vle-basic.md'), rawLatexNote, 'utf8')
    await writeFile(join(notesDir, 'mccabe-thiele.md'), '## 逐板计算与图解法\n直接写原生公式 $\\frac{R}{R+1}$。', 'utf8')

    const createPayloadPath = join(draftDir, 'create.json')
    await writeFile(
      createPayloadPath,
      JSON.stringify(
        {
          operationId: 'file-first-create-001',
          content: {
            title: '化工原理第六章·蒸馏',
            rootViewId: 'overview',
            nodes: [
              { id: 'vle-basic', title: '气液相平衡', summary: '建立二元物系相平衡方程与 y-x 图关系', category: 'blue', icon: 'formula', childViewId: 'vle-sub' },
              { id: 'tray-design', title: '板式塔计算', summary: '确定理论板数与回流比约束', category: 'sage', icon: 'layers', childViewId: 'tray-sub' },
              { id: 'mccabe-thiele', title: 'McCabe-Thiele 图解法', summary: '由操作线与平衡线阶梯作图求解理论板数', category: 'gold', icon: 'target' },
            ],
            views: [
              {
                id: 'overview',
                title: '第六章总览',
                parentViewId: null,
                groups: [],
                occurrences: [{ nodeId: 'vle-basic' }],
                relationIds: [],
              },
              {
                id: 'vle-sub',
                title: '气液相平衡子图',
                parentViewId: 'overview',
                centerNodeId: 'vle-basic',
                groups: [],
                occurrences: [{ nodeId: 'tray-design' }],
                relationIds: [],
              },
              {
                id: 'tray-sub',
                title: '板式塔三级子图',
                parentViewId: 'vle-sub',
                centerNodeId: 'tray-design',
                groups: [],
                occurrences: [{ nodeId: 'mccabe-thiele' }],
                relationIds: [],
              },
            ],
            relations: [],
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    // 重复提供同一节点笔记（notesDir + noteEntries）应被拒绝
    const conflictCreate = await client.callTool('atlas_create', {
      payloadFile: createPayloadPath,
      notesDir,
      noteEntries: [{ nodeId: 'vle-basic', markdown: '重复' }],
    })
    assert.equal(conflictCreate.isError, true)
    assert.equal(conflictCreate.payload.status, 'invalid_data')

    // 正常通过 payloadFile + notesDir 创建
    const created = await client.callTool('atlas_create', {
      payloadFile: createPayloadPath,
      notesDir,
    })
    assert.equal(created.isError, false, JSON.stringify(created.payload))
    const mapId = created.payload.mapId

    const read = await client.callTool('atlas_read', { mapId })
    assert.equal(read.isError, false)
    assert.equal(read.payload.map.views.length, 3)
    assert.equal(read.payload.notes['vle-basic'], rawLatexNote)
    assert.match(read.payload.notes['mccabe-thiele'], /\\frac\{R\}\{R\+1\}/)

    // 2. 通过 payloadFile + markdownFile 复用同一份变更草稿进行 preview + apply
    const updatedMdPath = join(draftDir, 'updated-note.md')
    await writeFile(updatedMdPath, '## 更新后的图解法\n保留核心公式并移除旧图块验证预览。', 'utf8')
    const changePayloadPath = join(draftDir, 'changes.json')
    await writeFile(
      changePayloadPath,
      JSON.stringify(
        {
          mapId,
          expectedFingerprint: read.payload.fingerprint,
          changes: [{ op: 'set_note', nodeId: 'vle-basic', markdownFile: 'updated-note.md' }],
        },
        null,
        2,
      ),
      'utf8',
    )

    // 同时传 markdown 与 markdownFile 应拒绝
    const ambiguous = await client.callTool('atlas_preview', {
      mapId,
      expectedFingerprint: read.payload.fingerprint,
      changes: [{ op: 'set_note', nodeId: 'vle-basic', markdown: 'a', markdownFile: updatedMdPath }],
    })
    assert.equal(ambiguous.isError, true)
    assert.equal(ambiguous.payload.status, 'invalid_data')

    // 预览（检测到移除 vle-curve 图块）
    const preview = await client.callTool('atlas_preview', { payloadFile: changePayloadPath })
    assert.equal(preview.isError, false, JSON.stringify(preview.payload))
    assert.ok(preview.payload.removals.some((r: string) => r.includes('vle-curve')))

    // 直接复用同一 payloadFile，行内仅补 operationId 与 previewToken 提交
    const applied = await client.callTool('atlas_apply', {
      payloadFile: changePayloadPath,
      operationId: 'file-first-apply-001',
      previewToken: preview.payload.previewToken,
    })
    assert.equal(applied.isError, false, JSON.stringify(applied.payload))

    const after = await client.callTool('atlas_read', { mapId, nodeIds: ['vle-basic'] })
    assert.equal(after.payload.notes['vle-basic'], '## 更新后的图解法\n保留核心公式并移除旧图块验证预览。')
  } finally {
    await client.close()
    await rm(workspace, { recursive: true, force: true })
    await rm(draftDir, { recursive: true, force: true })
  }
})

test('Stdio MCP Server：轻量 Markdown DSL 建图、format=dsl 导出、DSL 差异更新及旧格式导图自动升级', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-mcp-dsl-'))
  const draftDir = await mkdtemp(join(tmpdir(), 'dsh-mcp-dsl-draft-'))
  const client = new McpTestClient(['--workspace', workspace])
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    client.notify('notifications/initialized')

    // 1. 使用极简 Markdown DSL 创建 3 层嵌套子图（overview -> sub-1 -> sub-2）+ 跨视图复用节点 + 原生笔记目录
    const notesDir = join(draftDir, 'notes')
    await mkdir(notesDir, { recursive: true })
    await writeFile(join(notesDir, 'vle-basic.md'), '## 气液相平衡\n$$y = \\frac{\\alpha x}{1+(\\alpha-1)x}$$', 'utf8')
    await writeFile(join(notesDir, 'mccabe-thiele.md'), '## 阶梯作图法\n逐板求解理论板数。', 'utf8')

    const dslPath = join(draftDir, 'map.atlas.md')
    await writeFile(
      dslPath,
      [
        '# 化工原理第六章·蒸馏',
        'operationId: dsl-create-001',
        '',
        '## view overview | 第六章总览',
        '### group g1 | 1. 相平衡基础 [blue]',
        '- vle-basic [formula] 气液相平衡 -> sub:sub-1 | 建立二元物系相平衡方程与 y-x 平衡线',
        '- raoult [book] 拉乌尔定律 | 理想溶液气液相平衡边界条件',
        '### edges',
        '- vle-basic -> raoult : 理想特例',
        '',
        '## view sub-1 | 气液相平衡子图',
        '### group s1 | 1. 精馏塔计算 [sage]',
        '- tray-design [layers] 板式塔设计 -> sub:sub-2 | 确定理论板数与回流比约束',
        '- @raoult',
        '### edges',
        '- raoult ..> tray-design : 平衡基准',
        '',
        '## view sub-2 | 板式塔三级子图',
        '- mccabe-thiele [target, gold] McCabe-Thiele 图解法',
        '  > 通过操作线与平衡线阶梯作图求理论板数',
      ].join('\n'),
      'utf8',
    )

    const created = await client.callTool('atlas_create', { dslFile: dslPath, notesDir })
    assert.equal(created.isError, false, JSON.stringify(created.payload))
    const mapId = created.payload.mapId

    // 2. 用 format: 'dsl' 读取并验证往返结构完整
    const readDsl = await client.callTool('atlas_read', { mapId, format: 'dsl' })
    assert.equal(readDsl.isError, false, JSON.stringify(readDsl.payload))
    assert.equal(readDsl.payload.map, undefined)
    assert.match(readDsl.payload.dsl, /# 化工原理第六章·蒸馏/)
    assert.match(readDsl.payload.dsl, /## view sub-2 \| 板式塔三级子图 \(parent: sub-1, center: tray-design\)/)
    assert.match(readDsl.payload.dsl, /- @raoult/)

    // 3. 在磁盘模拟一份旧格式导图（v1 layout.json + 旧 dsh-plot 缺 version + 旧图片引用语法），测试旧图读取提示、DSL 差异更新与原子迁移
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
    await writeFile(
      join(legacyDir, 'layout.json'),
      JSON.stringify(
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
      ),
      'utf8',
    )
    await writeFile(
      join(legacyDir, 'notes', 'cond.md'),
      [
        '## 傅里叶定律',
        '',
        '```dsh-plot',
        '{"id":"fourier","type":"function","expr":"-2*x","xRange":[0,5],"yRange":[-10,0]}',
        '```',
      ].join('\n'),
      'utf8',
    )
    await writeFile(join(legacyDir, 'notes', 'conv.md'), '## 对流传热\n保留未修改节点的原始正文。', 'utf8')

    // 读取旧导图（DSL 格式），验证自动检测到 legacyMigration
    const legacyRead = await client.callTool('atlas_read', { mapId: legacyMapId, format: 'dsl' })
    assert.equal(legacyRead.isError, false, JSON.stringify(legacyRead.payload))
    assert.equal(legacyRead.payload.legacyMigration?.needsMigration, true)
    assert.ok(legacyRead.payload.legacyMigration.changes.length >= 2)

    // 基于导出的 DSL 编辑旧图：新增一个节点 + 一个子图（故意不写 [custom-rel-1] 测试自动复用原关系 ID），同时 migrateLegacy: true 一次原子升级！
    const editedDslPath = join(draftDir, 'legacy-edited.atlas.md')
    await writeFile(
      editedDslPath,
      [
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
      ].join('\n'),
      'utf8',
    )
    const partialNotesDir = join(draftDir, 'partial-notes')
    await mkdir(partialNotesDir, { recursive: true })
    await writeFile(join(partialNotesDir, 'rad.md'), '## 热辐射\n$$E_b = \\sigma T^4$$', 'utf8')

    const upgraded = await client.callTool('atlas_apply', {
      mapId: legacyMapId,
      expectedFingerprint: legacyRead.payload.fingerprint,
      operationId: 'upgrade-legacy-001',
      dslFile: editedDslPath,
      notesDir: partialNotesDir,
      migrateLegacy: true,
    })
    assert.equal(upgraded.isError, false, JSON.stringify(upgraded.payload))

    // 验证：1) 关系 custom-rel-1 被智能复用未误删；2) 旧版 layout 升到 v2 且 cond 手动坐标 (123,234) 完整保留；3) 旧 dsh-plot 升到 version 1；4) 未提及的 conv 笔记完整保留；5) 新增 rad 笔记与子图落盘
    const afterLegacy = await client.callTool('atlas_read', { mapId: legacyMapId })
    assert.equal(afterLegacy.isError, false)
    assert.equal(afterLegacy.payload.legacyMigration, undefined)
    assert.equal(afterLegacy.payload.map.title, '旧版传热导图（已升级）')
    assert.ok(afterLegacy.payload.map.relations.some((r: any) => r.id === 'custom-rel-1'))
    assert.equal(afterLegacy.payload.map.views.length, 2)
    assert.equal(afterLegacy.payload.notes.conv, '## 对流传热\n保留未修改节点的原始正文。')
    assert.match(afterLegacy.payload.notes.cond, /"version":1/)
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
    await rm(draftDir, { recursive: true, force: true })
  }
})
