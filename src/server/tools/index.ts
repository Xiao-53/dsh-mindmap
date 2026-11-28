import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { z } from 'zod'
import { AtlasError, createHostFiles, errorCode } from '../map-files.ts'
import { libraryFiles } from '../library-files.ts'
import { cleanupCreate } from '../cleanup-create.ts'
import { createHostDrafts } from './draft-storage.ts'
import { transactionPort, releaseFailedCreate } from './storage.ts'
import { ATLAS_TOOLS, AtlasToolEngine, AtlasToolError, type AtlasToolEnv, type AtlasToolName } from './engine.ts'

export { AtlasToolError }

function parameters(schema: z.ZodType): ParameterSchemaSpec {
  const root = z.toJSONSchema(schema) as Record<string, any>
  const defs: Record<string, any> = root.$defs ?? root.definitions ?? {}
  function convert(s: any, seen = new Set<string>()): any {
    if (!s || typeof s !== 'object') return { type: 'json' }
    if (typeof s.$ref === 'string') {
      if (seen.has(s.$ref)) return { type: 'json' }
      const refName = s.$ref.replace(/^#\/(?:\$defs|definitions)\//, '')
      if (defs[refName]) {
        const resolved = convert(defs[refName], new Set([...seen, s.$ref]))
        return typeof s.description === 'string' && !resolved.description
          ? { ...resolved, description: s.description }
          : resolved
      }
      return { type: 'json' }
    }
    if (Array.isArray(s.anyOf) || Array.isArray(s.oneOf)) {
      const list = (s.anyOf ?? s.oneOf).map((item: any) => convert(item, seen))
      if (list.length === 1) return list[0]
      if (list.length >= 2) {
        return {
          ...(typeof s.description === 'string' ? { description: s.description } : {}),
          oneOf: list,
        }
      }
      return { type: 'json' }
    }
    if (Array.isArray(s.type)) {
      if (s.type.length === 1) return convert({ ...s, type: s.type[0] }, seen)
      if (s.type.length >= 2) {
        return {
          ...(typeof s.description === 'string' ? { description: s.description } : {}),
          oneOf: s.type.map((t: string) => convert({ ...s, type: t }, seen)),
        }
      }
      return { type: 'json' }
    }
    const out: any = { type: typeof s.type === 'string' ? s.type : 'json' }
    if (typeof s.description === 'string') out.description = s.description
    if (s.enum) out.enum = s.enum
    if (s.const !== undefined) out.const = s.const
    if (out.type === 'object') {
      out.additionalProperties = Boolean(s.additionalProperties)
      const required = Array.isArray(s.required) ? s.required : []
      out.properties = Object.fromEntries(
        Object.entries(s.properties ?? {}).map(([k, v]) => [
          k,
          { ...convert(v, seen), ...(required.includes(k) ? { required: true } : {}) },
        ]),
      )
    }
    if (out.type === 'array' && s.items && !Array.isArray(s.items)) out.items = convert(s.items, seen)
    return out
  }
  return convert(root).properties ?? {}
}

export function registerTools(ctx: Context) {
  const engine = new AtlasToolEngine()

  function createEnv(exec: ToolExecution): AtlasToolEnv {
    if (!exec.agent) throw new AtlasError('session_unavailable', '地图工具需要来源会话')
    const policy = ctx.sandboxPolicy.resolve({ session: exec.agent.session })
    const workspaceRoot = policy.workspaceRoot
    const scope = { sessionId: exec.agent.id, workspaceRoot }
    const port = createHostFiles(ctx, scope, exec.signal, policy)
    const drafts = createHostDrafts(ctx, scope, exec.signal, policy)
    return {
      workspaceRoot,
      readOnly: policy.mode === 'read-only',
      signal: exec.signal,
      port,
      drafts,
      readLibrary: () => libraryFiles(ctx, scope, exec.signal).read(),
      transactionPort: mapId => transactionPort(ctx, scope, mapId, policy),
      releaseFailedCreate: (mapId, operationId, request, code) =>
        releaseFailedCreate(ctx, scope, mapId, operationId, request, policy, code),
      cleanupCreate: (mapId, operationId) =>
        cleanupCreate(ctx, scope, mapId, operationId, policy, exec.signal),
      requestApproval: async (reason: string, toolName: AtlasToolName) => {
        const outcome = await ctx.approval.request({
          agent: exec.agent!,
          toolName,
          callId: exec.callId,
          reason,
          signal: exec.signal,
        })
        return outcome === 'allowed-once'
      },
    }
  }

  for (const tool of ATLAS_TOOLS) {
    ctx.tools.register(
      defineTool({
        name: tool.name,
        description: tool.description,
        parameters: parameters(tool.schema),
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
          let env: AtlasToolEnv
          try {
            env = createEnv(exec)
          } catch (e) {
            throw new AtlasToolError(
              errorCode(e),
              e instanceof Error ? e.message : String(e),
              e instanceof AtlasError ? e.diagnostics : [],
            )
          }
          return engine.execute(tool.name, args, env)
        },
      }),
    )
  }
}
