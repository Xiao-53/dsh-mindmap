import { readFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Readable, Writable } from 'node:stream'
import { externalMindmapInstructions, mindmapDescription } from '../server/prompts/authoring.ts'
import { ATLAS_TOOLS, AtlasToolEngine, AtlasToolError, type AtlasToolName } from '../server/tools/engine.ts'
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

## 外部 Agent MCP 调用补充说明

- **大导图/长正文首选“先写草稿文件 → 再传路径调用”（零重复输出、免 JSON 转义）**：
  - 新建：先用文件工具把结构写入临时 JSON 文件（如 \`draft/map.json\`，包含 \`operationId\` 与 \`content\`），把各节点详情按原生 Markdown 分别写入 \`draft/notes/<nodeId>.md\`（公式 \`\\frac\` 与 \`dsh-plot\` 均无需 JSON 转义），最后只用一行调用 \`atlas_create({ payloadFile: "<path>/map.json", notesDir: "<path>/notes" })\`。若校验报错，只局部修改出错文件再重调即可，绝不重复输出几千行 JSON。
  - 修改/预览：\`atlas_preview\` 与 \`atlas_apply\` 同样支持 \`payloadFile\`，且 \`set_note\` / \`insert_note_content\` 支持用 \`markdownFile\` 指向本地 \`.md\` 文件替代行内 \`markdown\`；删除类变更可先 \`atlas_preview({ payloadFile })\`，再直接 \`atlas_apply({ payloadFile, operationId, previewToken })\`。
  - 若仅有少量轻量内容直接行内传参，\`atlas_create\` 优先使用 \`noteEntries: [{ "nodeId": "...", "markdown": "..." }]\`（避免自由字典 \`notes\` 被部分模型序列化为 \`null\`）。`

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

async function prepareToolArgs(name: AtlasToolName, raw: unknown, workspaceRoot: string): Promise<unknown> {
  if (name !== 'atlas_create' && name !== 'atlas_preview' && name !== 'atlas_apply') {
    return raw
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const inline = raw as Record<string, unknown>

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

  if (name === 'atlas_create') {
    const merged: Record<string, string> = {}

    if (combined.notesDir !== undefined) {
      if (typeof combined.notesDir !== 'string') {
        throw new AtlasToolError('invalid_data', 'notesDir 必须为目录路径字符串')
      }
      const notesDirBase = typeof inline.notesDir === 'string' ? workspaceRoot : payloadNotesDir !== undefined ? payloadBaseDir : workspaceRoot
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

    delete combined.notesDir
    delete combined.noteEntries
    return { ...combined, notes: merged }
  }

  // atlas_preview / atlas_apply：支持在变更项中用 markdownFile 替代行内 markdown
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

  return combined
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
          const normalizedArgs = await prepareToolArgs(name as AtlasToolName, toolArgs, workspace)
          const result = await engine.execute(name as AtlasToolName, normalizedArgs, env)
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
