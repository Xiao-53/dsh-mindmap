import { readFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Readable, Writable } from 'node:stream'
import { externalMindmapInstructions, mindmapDescription } from '../server/prompts/authoring.ts'
import { AtlasError, readSnapshot } from '../server/map-files.ts'
import { ATLAS_TOOLS, AtlasToolEngine, AtlasToolError, type AtlasToolEnv, type AtlasToolName } from '../server/tools/engine.ts'
import { planLegacyMapMigration } from '../shared/legacy-migrate.ts'
import { isValidNormalizedPlot } from '../shared/note-plot.ts'
import { diffMapToChanges, formatAtlasDsl, parseAtlasDsl } from './dsl.ts'
import { createNodeAtlasEnv } from './node-storage.ts'
import { zodToMcpInputSchema } from './schema.ts'

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
const ROOTS_TIMEOUT_MS = 5000

const SERVER_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, any>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export interface CliOptions {
  workspace?: string
  readOnly: boolean
}

export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  let workspace: string | undefined
  let readOnly = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--readonly' || arg === '--read-only') {
      readOnly = true
    } else if (arg === '--workspace') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        throw new Error('--workspace 缺少目录路径参数')
      }
      workspace = resolve(next)
      i++
    } else if (arg.startsWith('--workspace=')) {
      const value = arg.slice('--workspace='.length).trim()
      if (!value) throw new Error('--workspace 缺少目录路径参数')
      workspace = resolve(value)
    } else if (arg === '--help' || arg === '-h') {
      process.stderr.write(
        'Usage: node scripts/mcp-server.mjs [--workspace <dir>] [--readonly]\n',
      )
      process.exit(0)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (!workspace && env.ATLAS_WORKSPACE?.trim()) {
    workspace = resolve(env.ATLAS_WORKSPACE.trim())
  }
  return { workspace, readOnly }
}

export interface McpServerOptions {
  workspace?: string
  readOnly?: boolean
  cwd?: string
  input?: Readable
  output?: Writable
  log?: (message: string) => void
}

function firstFileRoot(roots: unknown): string | undefined {
  if (!Array.isArray(roots)) return undefined
  for (const item of roots) {
    if (!item || typeof item !== 'object' || typeof (item as { uri?: unknown }).uri !== 'string') continue
    const uri = (item as { uri: string }).uri
    if (!uri.startsWith('file:')) continue
    try {
      return resolve(fileURLToPath(uri))
    } catch {
      continue
    }
  }
  return undefined
}

const MAX_PAYLOAD_FILE_BYTES = 16 * 1024 * 1024
const MAX_NOTE_FILE_BYTES = 4 * 1024 * 1024
const MAX_NOTES_DIR_TOTAL_BYTES = 48 * 1024 * 1024
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/

const MCP_INSTRUCTIONS_ADDENDUM = `

## 外部 Agent MCP 调用补充说明（轻量 DSL + 文件优先 + 旧图适配）

- **新建中大型导图首选轻量 Markdown DSL + 原生笔记目录（省 ~65% 结构 token、免转义、零重复输出）**：
  1. 用文件工具写结构文件 \`draft/map.atlas.md\`（自动推导 \`occurrences\`、\`relationIds\`、\`relation.id\` 与多层子图双向指针）以及各节点原文 \`draft/notes/<nodeId>.md\`（公式 \`\\frac\` 与 \`dsh-plot\` 免 JSON 转义）：
     \`\`\`markdown
     # 地图标题

     ## view overview | 总览
     ### group g1 | 1. 分组标题 [blue]
     - node-a [formula] 节点标题 -> sub:sub-a | 一句话可检验摘要
     - node-b [book] 另一节点 | 一句话可检验摘要
     - @reused-node
     ### edges
     - node-a -> node-b
     - node-a ..> node-b : 补充说明

     ## view sub-a | 子图标题
     - child-1 [target] 子节点 | 摘要
     \`\`\`
     说明：\`->\` 为 \`dependency\`，\`..>\` 为 \`supplement\`；\`[meta]\` 可省略（默认继承分组色与图标）；节点可挂 \`-> sub:<子图ID>\` 形成**总览 → 子图 → 子图的子图**任意多层下钻；跨视图复用节点写 \`- @nodeId\`。
  2. 只发一条极短调用：\`atlas_create({ operationId: "...", dslFile: "<path>/map.atlas.md", notesDir: "<path>/notes" })\`。校验报错只改出错行再重调即可。
- **读取与更新已有/旧格式导图**：
  - 用 \`atlas_read({ mapId, format: "dsl" })\` 直接以轻量 DSL 读出任意已有导图（含旧 JSON 导图）；若该图存在旧版布局/旧版图表/旧图片引用，返回结果会附带 \`legacyMigration\` 提示。
  - 更新已有导图时，把读出的 DSL 写入本地文件局部修改（新增子图/节点/连线），修改过的节点笔记放进 \`notesDir\`，然后用 \`atlas_apply({ mapId, expectedFingerprint, operationId, dslFile, notesDir })\`（含删除时先 \`atlas_preview\` 取 \`previewToken\`）——工具自动计算最小差异，**未改动的节点正文与手动坐标完全保留**。
  - 若旧图需要升级格式，可在 \`atlas_apply\` 中附加 \`migrateLegacy: true\`（可与本次修改合并在同一次原子事务中完成，也可不传修改项单独升级）。`

const MCP_INSTRUCTIONS = `${externalMindmapInstructions}${MCP_INSTRUCTIONS_ADDENDUM}`

function resolveDraftPath(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) throw new AtlasToolError('invalid_data', '草稿文件路径不能为空')
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed)
}

async function readDraftTextFile(absPath: string, maxBytes: number, label: string): Promise<string> {
  let info
  try {
    info = await stat(absPath)
  } catch {
    throw new AtlasToolError('invalid_data', `${label}不存在或无法访问：${absPath}`)
  }
  if (!info.isFile()) {
    throw new AtlasToolError('invalid_data', `${label}必须是普通文件：${absPath}`)
  }
  if (info.size > maxBytes) {
    throw new AtlasToolError('resource_too_large', `${label}超过大小限制（${Math.round(maxBytes / 1024 / 1024)} MiB）：${absPath}`)
  }
  const text = await readFile(absPath, 'utf8')
  return text.replace(/^\uFEFF/, '')
}

async function readDraftJsonObject(absPath: string): Promise<Record<string, unknown>> {
  const text = await readDraftTextFile(absPath, MAX_PAYLOAD_FILE_BYTES, 'payloadFile')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new AtlasToolError(
      'invalid_data',
      `payloadFile JSON 解析失败（${absPath}）：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AtlasToolError('invalid_data', `payloadFile 顶层必须是 JSON 对象：${absPath}`)
  }
  return parsed as Record<string, unknown>
}

async function readNotesDirectory(dirAbs: string): Promise<Record<string, string>> {
  let info
  try {
    info = await stat(dirAbs)
  } catch {
    throw new AtlasToolError('invalid_data', `notesDir 不存在或无法访问：${dirAbs}`)
  }
  if (!info.isDirectory()) {
    throw new AtlasToolError('invalid_data', `notesDir 必须是目录：${dirAbs}`)
  }
  const entries = await readdir(dirAbs, { withFileTypes: true })
  const notes: Record<string, string> = {}
  let totalBytes = 0
  for (const entry of entries) {
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue
    const nodeId = entry.name.replace(/\.md$/i, '')
    if (!NODE_ID_PATTERN.test(nodeId)) {
      throw new AtlasToolError('invalid_data', `notesDir 文件名对应的节点 ID 非法：${entry.name}`)
    }
    if (Object.hasOwn(notes, nodeId)) {
      throw new AtlasToolError('invalid_data', `notesDir 存在重复节点笔记：${nodeId}`)
    }
    const fileAbs = join(dirAbs, entry.name)
    const content = await readDraftTextFile(fileAbs, MAX_NOTE_FILE_BYTES, `节点笔记 ${entry.name}`)
    totalBytes += Buffer.byteLength(content, 'utf8')
    if (totalBytes > MAX_NOTES_DIR_TOTAL_BYTES) {
      throw new AtlasToolError('resource_too_large', `notesDir 笔记总大小超过 ${Math.round(MAX_NOTES_DIR_TOTAL_BYTES / 1024 / 1024)} MiB 上限`)
    }
    notes[nodeId] = content
  }
  return notes
}

async function collectNotesUpdates(
  combined: Record<string, unknown>,
  inlineNotesDir: unknown,
  payloadNotesDir: string | undefined,
  payloadBaseDir: string,
  workspaceRoot: string,
): Promise<{ hasNotes: boolean; notes: Record<string, string> }> {
  const hasNotes =
    combined.notesDir !== undefined ||
    combined.notes !== undefined ||
    combined.noteEntries !== undefined
  const merged: Record<string, string> = {}

  if (combined.notesDir !== undefined) {
    if (typeof combined.notesDir !== 'string') {
      throw new AtlasToolError('invalid_data', 'notesDir 必须为目录路径字符串')
    }
    const notesDirBase =
      typeof inlineNotesDir === 'string'
        ? workspaceRoot
        : payloadNotesDir !== undefined
          ? payloadBaseDir
          : workspaceRoot
    const dirAbs = resolveDraftPath(combined.notesDir, notesDirBase)
    Object.assign(merged, await readNotesDirectory(dirAbs))
  }

  if (combined.notes !== undefined) {
    if (!combined.notes || typeof combined.notes !== 'object' || Array.isArray(combined.notes)) {
      throw new AtlasToolError('invalid_data', 'notes 必须为 nodeId 到 Markdown 字符串的映射对象')
    }
    for (const [key, value] of Object.entries(combined.notes as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        throw new AtlasToolError('invalid_data', `notes.${key} 必须为字符串`)
      }
      if (Object.hasOwn(merged, key)) {
        throw new AtlasToolError('invalid_data', `节点笔记在 notesDir 与 notes 中重复提供：${key}`)
      }
      merged[key] = value
    }
  }

  if (combined.noteEntries !== undefined) {
    if (!Array.isArray(combined.noteEntries)) {
      throw new AtlasToolError('invalid_data', 'noteEntries 必须为数组')
    }
    const seen = new Set<string>()
    for (const item of combined.noteEntries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new AtlasToolError('invalid_data', 'noteEntries 每项必须为 { nodeId, markdown } 对象')
      }
      const { nodeId, markdown, ...extra } = item as Record<string, unknown>
      if (Object.keys(extra).length > 0 || typeof nodeId !== 'string' || typeof markdown !== 'string') {
        throw new AtlasToolError('invalid_data', 'noteEntries 每项仅允许包含字符串字段 nodeId 与 markdown')
      }
      if (seen.has(nodeId) || Object.hasOwn(merged, nodeId)) {
        throw new AtlasToolError('invalid_data', `noteEntries 中存在重复节点笔记：${nodeId}`)
      }
      seen.add(nodeId)
      merged[nodeId] = markdown
    }
  }

  return { hasNotes, notes: merged }
}

interface PreparedToolCall {
  args: unknown
  migrateLegacy?: boolean
  readFormat?: 'json' | 'dsl'
  shortCircuitResult?: Record<string, unknown>
}

async function prepareToolCall(
  name: AtlasToolName,
  raw: unknown,
  workspaceRoot: string,
  env: AtlasToolEnv,
): Promise<PreparedToolCall> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { args: raw }
  }
  const inline = raw as Record<string, unknown>

  if (name === 'atlas_read') {
    let readFormat: 'json' | 'dsl' = 'json'
    if (inline.format !== undefined) {
      if (inline.format !== 'json' && inline.format !== 'dsl') {
        throw new AtlasToolError('invalid_data', 'format 仅支持 json 或 dsl')
      }
      readFormat = inline.format
    }
    const { format: _f, ...rest } = inline
    return { args: rest, readFormat }
  }

  if (name !== 'atlas_create' && name !== 'atlas_preview' && name !== 'atlas_apply') {
    return { args: raw }
  }

  let payloadBaseDir = workspaceRoot
  let combined: Record<string, unknown> = { ...inline }
  let payloadNotesDir: string | undefined

  if (inline.payloadFile !== undefined) {
    if (typeof inline.payloadFile !== 'string') {
      throw new AtlasToolError('invalid_data', 'payloadFile 必须为文件路径字符串')
    }
    const payloadAbs = resolveDraftPath(inline.payloadFile, workspaceRoot)
    const fromFile = await readDraftJsonObject(payloadAbs)
    if (typeof fromFile.notesDir === 'string') {
      payloadNotesDir = fromFile.notesDir
    }
    payloadBaseDir = dirname(payloadAbs)
    const { payloadFile: _pf, ...inlineOverrides } = inline
    combined = { ...fromFile, ...inlineOverrides }
  }
  delete combined.payloadFile

  // 解析可选的 dslFile / dsl
  let dslSource: string | undefined
  if (combined.dslFile !== undefined && combined.dsl !== undefined) {
    throw new AtlasToolError('invalid_data', '不能同时指定 dslFile 与 dsl')
  }
  if (combined.dslFile !== undefined) {
    if (typeof combined.dslFile !== 'string') {
      throw new AtlasToolError('invalid_data', 'dslFile 必须为文件路径字符串')
    }
    const dslAbs = resolveDraftPath(combined.dslFile, typeof inline.dslFile === 'string' ? workspaceRoot : payloadBaseDir)
    dslSource = await readDraftTextFile(dslAbs, MAX_PAYLOAD_FILE_BYTES, 'dslFile')
  } else if (combined.dsl !== undefined) {
    if (typeof combined.dsl !== 'string') {
      throw new AtlasToolError('invalid_data', 'dsl 必须为字符串')
    }
    dslSource = combined.dsl
  }
  delete combined.dslFile
  delete combined.dsl

  if (name === 'atlas_create') {
    if (dslSource !== undefined) {
      if (combined.content !== undefined) {
        throw new AtlasToolError('invalid_data', '不能同时指定 dsl/dslFile 与 content')
      }
      const parsed = parseAtlasDsl(dslSource)
      combined.content = parsed.content
      if (combined.operationId === undefined && parsed.operationId) {
        combined.operationId = parsed.operationId
      }
    }
    const { notes } = await collectNotesUpdates(combined, inline.notesDir, payloadNotesDir, payloadBaseDir, workspaceRoot)
    delete combined.notesDir
    delete combined.noteEntries
    return { args: { ...combined, notes } }
  }

  // atlas_preview / atlas_apply
  let migrateLegacy = false
  if (combined.migrateLegacy !== undefined) {
    if (typeof combined.migrateLegacy !== 'boolean') {
      throw new AtlasToolError('invalid_data', 'migrateLegacy 必须为布尔值')
    }
    migrateLegacy = combined.migrateLegacy
  }
  delete combined.migrateLegacy

  const { hasNotes, notes: notesUpdates } = await collectNotesUpdates(
    combined,
    inline.notesDir,
    payloadNotesDir,
    payloadBaseDir,
    workspaceRoot,
  )
  delete combined.notesDir
  delete combined.noteEntries
  delete combined.notes

  if (dslSource !== undefined) {
    if (combined.changes !== undefined) {
      throw new AtlasToolError('invalid_data', '不能同时指定 dsl/dslFile 与 changes')
    }
    if (typeof combined.mapId !== 'string' || typeof combined.expectedFingerprint !== 'string') {
      throw new AtlasToolError('invalid_data', '使用 dsl/dslFile 更新导图时必须提供 mapId 与 expectedFingerprint')
    }
    const snapshot = await readSnapshot(env.port, combined.mapId)
    if (snapshot.fingerprint !== combined.expectedFingerprint) {
      throw new AtlasToolError('version_conflict', '地图变化，请重新读取')
    }
    const parsed = parseAtlasDsl(dslSource)
    if (name === 'atlas_apply' && combined.operationId === undefined && parsed.operationId) {
      combined.operationId = parsed.operationId
    }
    const diffChanges = diffMapToChanges(snapshot.map, parsed.content, {
      currentNotes: snapshot.notes,
      ...(hasNotes ? { notesUpdates } : {}),
    })
    if (diffChanges.length === 0 && !migrateLegacy) {
      return {
        args: combined,
        shortCircuitResult: {
          status: name === 'atlas_preview' ? 'preview' : 'success',
          mapId: combined.mapId,
          ...(name === 'atlas_apply' && typeof combined.operationId === 'string' ? { operationId: combined.operationId } : {}),
          affectedIds: [],
          ...(name === 'atlas_preview' ? { removals: [] } : { fingerprint: snapshot.fingerprint }),
          noChange: true,
          summary: '内容与当前导图一致，无需变更',
        },
      }
    }
    combined.changes = diffChanges
  } else if (combined.changes === undefined && hasNotes) {
    if (typeof combined.mapId !== 'string' || typeof combined.expectedFingerprint !== 'string') {
      throw new AtlasToolError('invalid_data', '使用 notesDir/noteEntries 更新正文时必须提供 mapId 与 expectedFingerprint')
    }
    const snapshot = await readSnapshot(env.port, combined.mapId)
    if (snapshot.fingerprint !== combined.expectedFingerprint) {
      throw new AtlasToolError('version_conflict', '地图变化，请重新读取')
    }
    const noteChanges: Record<string, unknown>[] = []
    for (const [nodeId, markdown] of Object.entries(notesUpdates)) {
      if (!snapshot.map.nodes.some(n => n.id === nodeId)) {
        throw new AtlasToolError('invalid_data', `笔记目标节点不存在：${nodeId}`)
      }
      if ((snapshot.notes[nodeId] ?? '') === markdown) continue
      noteChanges.push(markdown ? { op: 'set_note', nodeId, markdown } : { op: 'remove_note', nodeId })
    }
    if (noteChanges.length === 0 && !migrateLegacy) {
      return {
        args: combined,
        shortCircuitResult: {
          status: name === 'atlas_preview' ? 'preview' : 'success',
          mapId: combined.mapId,
          ...(name === 'atlas_apply' && typeof combined.operationId === 'string' ? { operationId: combined.operationId } : {}),
          affectedIds: [],
          ...(name === 'atlas_preview' ? { removals: [] } : { fingerprint: snapshot.fingerprint }),
          noChange: true,
          summary: '笔记内容与当前导图一致，无需变更',
        },
      }
    }
    combined.changes = noteChanges
  } else if (combined.changes === undefined && migrateLegacy) {
    combined.changes = []
  }

  // 支持在 changes 变更项中用 markdownFile 替代行内 markdown
  if (Array.isArray(combined.changes)) {
    const resolvedChanges = []
    for (const item of combined.changes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        resolvedChanges.push(item)
        continue
      }
      const change = item as Record<string, unknown>
      if (change.markdownFile === undefined) {
        resolvedChanges.push(change)
        continue
      }
      if (typeof change.markdownFile !== 'string') {
        throw new AtlasToolError('invalid_data', 'markdownFile 必须为文件路径字符串')
      }
      if (change.markdown !== undefined) {
        throw new AtlasToolError('invalid_data', '同一变更项不能同时指定 markdown 与 markdownFile')
      }
      const mdAbs = resolveDraftPath(change.markdownFile, payloadBaseDir)
      const markdown = await readDraftTextFile(mdAbs, MAX_NOTE_FILE_BYTES, 'markdownFile')
      const { markdownFile: _mf, ...rest } = change
      resolvedChanges.push({ ...rest, markdown })
    }
    combined.changes = resolvedChanges
  }

  return { args: combined, migrateLegacy }
}

export function createMcpServer(options: McpServerOptions = {}) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const log = options.log ?? ((msg: string) => { process.stderr.write(`[dsh-mindmap-mcp] ${msg}\n`) })
  const pinnedWorkspace = options.workspace ? resolve(options.workspace) : undefined
  const readOnly = Boolean(options.readOnly)
  const fallbackCwd = resolve(options.cwd ?? process.cwd())

  const engine = new AtlasToolEngine()
  const toolMap = new Map(ATLAS_TOOLS.map(tool => [tool.name, tool]))
  const serializedTools = ATLAS_TOOLS.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: zodToMcpInputSchema(tool.schema, tool.name),
    annotations: tool.annotations,
  }))

  let clientSupportsRoots = false
  let rootWorkspace: string | undefined
  let rootsRefreshPromise: Promise<void> | undefined
  let nextServerRequestId = 1
  const pendingClientRequests = new Map<
    string,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()
  const activeToolCalls = new Map<string, AbortController>()

  function send(message: Record<string, unknown>) {
    output.write(`${JSON.stringify(message)}\n`)
  }

  function sendResult(id: string | number | null, result: unknown) {
    send({ jsonrpc: '2.0', id, result })
  }

  function sendError(id: string | number | null, code: number, message: string, data?: unknown) {
    send({
      jsonrpc: '2.0',
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    })
  }

  function requestClient(method: string, params?: Record<string, unknown>, timeoutMs = ROOTS_TIMEOUT_MS): Promise<any> {
    const id = `srv-${nextServerRequestId++}`
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pendingClientRequests.delete(id)
        rejectPromise(new Error(`客户端请求超时：${method}`))
      }, timeoutMs)
      timer.unref?.()
      pendingClientRequests.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })
    })
  }

  function refreshRoots(): Promise<void> {
    if (pinnedWorkspace || !clientSupportsRoots) return Promise.resolve()
    const promise = requestClient('roots/list')
      .then(result => {
        const picked = firstFileRoot(result?.roots)
        if (picked) {
          rootWorkspace = picked
        }
      })
      .catch(error => {
        log(`获取客户端 roots/list 失败，回退当前目录：${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        if (rootsRefreshPromise === promise) rootsRefreshPromise = undefined
      })
    rootsRefreshPromise = promise
    return promise
  }

  async function currentWorkspace(): Promise<string> {
    if (pinnedWorkspace) return pinnedWorkspace
    if (rootsRefreshPromise) await rootsRefreshPromise
    return rootWorkspace ?? fallbackCwd
  }

  async function handleRequest(msg: JsonRpcRequest) {
    const hasId = msg.id !== undefined
    const id = msg.id ?? null

    if (msg.method === 'notifications/initialized') {
      void refreshRoots()
      return
    }
    if (msg.method === 'notifications/roots/list_changed') {
      void refreshRoots()
      return
    }
    if (msg.method === 'notifications/cancelled') {
      const targetId = msg.params?.requestId
      if (targetId !== undefined && targetId !== null) {
        activeToolCalls.get(String(targetId))?.abort(new Error(String(msg.params?.reason ?? '请求已取消')))
      }
      return
    }

    if (!hasId) return

    try {
      if (msg.method === 'initialize') {
        const requestedVersion = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : ''
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION
        clientSupportsRoots = Boolean(msg.params?.capabilities?.roots)
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: 'dsh-mindmap',
            version: SERVER_VERSION,
          },
          instructions: MCP_INSTRUCTIONS,
        })
        return
      }

      if (msg.method === 'ping') {
        sendResult(id, {})
        return
      }

      if (msg.method === 'tools/list') {
        sendResult(id, { tools: serializedTools })
        return
      }

      if (msg.method === 'tools/call') {
        const name = msg.params?.name
        if (typeof name !== 'string' || !toolMap.has(name as AtlasToolName)) {
          sendError(id, -32602, `未知工具：${String(name)}`)
          return
        }
        const toolArgs = msg.params?.arguments ?? {}
        const controller = new AbortController()
        const key = String(id)
        activeToolCalls.set(key, controller)
        try {
          const workspace = await currentWorkspace()
          const env = createNodeAtlasEnv(workspace, { readOnly, signal: controller.signal })
          const prepared = await prepareToolCall(name as AtlasToolName, toolArgs, workspace, env)
          let result: any
          if (prepared.shortCircuitResult) {
            result = prepared.shortCircuitResult
          } else {
            result = await engine.execute(
              name as AtlasToolName,
              prepared.args,
              env,
              prepared.migrateLegacy ? { migrateLegacy: true } : undefined,
            )
            if (name === 'atlas_read' && result?.map) {
              const snapshot = await readSnapshot(env.port, result.map.id)
              const legacy = planLegacyMapMigration(snapshot, isValidNormalizedPlot)
              if (prepared.readFormat === 'dsl') {
                const { map, ...rest } = result
                result = {
                  ...rest,
                  mapId: map.id,
                  title: map.title,
                  dsl: formatAtlasDsl(map),
                  ...(legacy.needsMigration ? { legacyMigration: { needsMigration: true, changes: legacy.changes } } : {}),
                }
              } else if (legacy.needsMigration) {
                result = {
                  ...result,
                  legacyMigration: { needsMigration: true, changes: legacy.changes },
                }
              }
            }
          }
          sendResult(id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          })
        } catch (error) {
          if (error instanceof AtlasToolError) {
            sendResult(id, {
              content: [{ type: 'text', text: error.message }],
              isError: true,
            })
          } else if (error instanceof AtlasError) {
            sendResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: error.code,
                    message: error.message,
                    diagnostics: error.diagnostics,
                  }),
                },
              ],
              isError: true,
            })
          } else {
            sendResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: 'internal_error',
                    message: error instanceof Error ? error.message : String(error),
                    diagnostics: [],
                  }),
                },
              ],
              isError: true,
            })
          }
        } finally {
          activeToolCalls.delete(key)
        }
        return
      }

      if (msg.method === 'prompts/list') {
        sendResult(id, {
          prompts: [
            {
              name: 'mindmap',
              description: mindmapDescription,
              arguments: [
                {
                  name: 'task',
                  description: '可选：本次需要创建、读取或修改思维导图的具体任务说明',
                  required: false,
                },
              ],
            },
          ],
        })
        return
      }

      if (msg.method === 'prompts/get') {
        const promptName = msg.params?.name
        if (promptName !== 'mindmap') {
          sendError(id, -32602, `未知 Prompt：${String(promptName)}`)
          return
        }
        const task = typeof msg.params?.arguments?.task === 'string' ? msg.params.arguments.task.trim() : ''
        const promptText = task
          ? `${MCP_INSTRUCTIONS}\n\n## 当前任务\n\n${task}`
          : MCP_INSTRUCTIONS
        sendResult(id, {
          description: mindmapDescription,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: promptText,
              },
            },
          ],
        })
        return
      }

      sendError(id, -32601, `不支持的方法：${msg.method}`)
    } catch (error) {
      sendError(id, -32603, error instanceof Error ? error.message : String(error))
    }
  }

  function handleMessage(rawLine: string) {
    const line = rawLine.trim()
    if (!line) return
    let parsed: any
    try {
      parsed = JSON.parse(line)
    } catch {
      sendError(null, -32700, 'JSON 解析失败')
      return
    }
    if (!parsed || typeof parsed !== 'object' || parsed.jsonrpc !== '2.0') {
      sendError(parsed?.id ?? null, -32600, '无效的 JSON-RPC 2.0 消息')
      return
    }

    // 处理客户端返回给本服务端请求的响应（如 roots/list）
    if (typeof parsed.method !== 'string' && parsed.id !== undefined) {
      const pending = pendingClientRequests.get(String(parsed.id))
      if (!pending) return
      clearTimeout(pending.timer)
      pendingClientRequests.delete(String(parsed.id))
      const response = parsed as JsonRpcResponse
      if (response.error) {
        pending.reject(new Error(response.error.message))
      } else {
        pending.resolve(response.result)
      }
      return
    }

    if (typeof parsed.method !== 'string') {
      sendError(parsed.id ?? null, -32600, '缺少 method 字段')
      return
    }

    void handleRequest(parsed as JsonRpcRequest)
  }

  let buffer = ''
  const onData = (chunk: string | Buffer) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      handleMessage(line)
      newlineIndex = buffer.indexOf('\n')
    }
  }

  const onEnd = () => {
    if (buffer.trim()) {
      handleMessage(buffer)
      buffer = ''
    }
    for (const pending of pendingClientRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('输入流已关闭'))
    }
    pendingClientRequests.clear()
    for (const controller of activeToolCalls.values()) {
      controller.abort(new Error('输入流已关闭'))
    }
    activeToolCalls.clear()
  }

  return {
    start() {
      input.setEncoding('utf8')
      input.on('data', onData)
      input.on('end', onEnd)
      input.resume()
    },
    stop() {
      input.off('data', onData)
      input.off('end', onEnd)
      onEnd()
    },
  }
}

export function startMcpServer(argv: readonly string[] = process.argv.slice(2)) {
  const cli = parseCliArgs(argv)
  const server = createMcpServer({
    workspace: cli.workspace,
    readOnly: cli.readOnly,
  })
  server.start()
  return server
}
