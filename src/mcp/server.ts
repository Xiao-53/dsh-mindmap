import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Readable, Writable } from 'node:stream'
import { externalMindmapInstructions, mindmapAuthoring, mindmapDescription } from '../server/prompts/authoring.ts'
import { AtlasError } from '../server/map-files.ts'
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
  noInstructions: boolean
}

export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  let workspace: string | undefined
  let readOnly = false
  let noInstructions = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--readonly' || arg === '--read-only') {
      readOnly = true
    } else if (arg === '--no-instructions') {
      noInstructions = true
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
        'Usage: node scripts/mcp-server.mjs [--workspace <dir>] [--readonly] [--no-instructions]\n',
      )
      process.exit(0)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (!workspace && env.ATLAS_WORKSPACE?.trim()) {
    workspace = resolve(env.ATLAS_WORKSPACE.trim())
  }
  if (!noInstructions && /^(1|true|yes)$/i.test(env.ATLAS_NO_INSTRUCTIONS?.trim() ?? '')) {
    noInstructions = true
  }
  return { workspace, readOnly, noInstructions }
}

export interface McpServerOptions {
  workspace?: string
  readOnly?: boolean
  noInstructions?: boolean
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

export function createMcpServer(options: McpServerOptions = {}) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const log = options.log ?? ((msg: string) => { process.stderr.write(`[dsh-mindmap-mcp] ${msg}\n`) })
  const pinnedWorkspace = options.workspace ? resolve(options.workspace) : undefined
  const readOnly = Boolean(options.readOnly)
  const noInstructions = Boolean(options.noInstructions)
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
          ...(noInstructions ? {} : { instructions: externalMindmapInstructions }),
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
          const result = await engine.execute(name as AtlasToolName, toolArgs, env)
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
          ? `${mindmapAuthoring}\n\n## 当前任务\n\n${task}`
          : mindmapAuthoring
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
    noInstructions: cli.noInstructions,
  })
  server.start()
  return server
}
