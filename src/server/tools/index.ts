import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { createDshMapRepository } from '../map-repository.ts'
import { AtlasError, errorCode } from '../workspace-fs.ts'
import {
  ATLAS_TOOLS,
  AtlasToolEngine,
  AtlasToolError,
  type AtlasToolEnv,
  type AtlasToolName,
} from './engine.ts'
import { compileDshParameterSchema } from './schemas.ts'

export { AtlasToolError }

export function registerTools(ctx: Context) {
  const engine = new AtlasToolEngine()

  function createEnv(exec: ToolExecution): AtlasToolEnv {
    if (!exec.agent) throw new AtlasError('session_unavailable', '地图工具需要来源会话')
    const policy = ctx.sandboxPolicy.resolve({ session: exec.agent.session })
    const workspaceRoot = policy.workspaceRoot
    const scope = { sessionId: exec.agent.id, workspaceRoot }
    const repository = createDshMapRepository(ctx, scope, exec.signal, policy)
    return {
      workspaceRoot,
      readOnly: policy.mode === 'read-only',
      signal: exec.signal,
      repository,
      port: repository.storage.mapPort,
      drafts: repository.storage.drafts,
      readLibrary: () => repository.readLibrary(),
      transactionPort: (mapId) => repository.unabortableStorage.transactionPort(mapId),
      releaseFailedCreate: (mapId, operationId, request, code) =>
        repository.releaseFailedCreate(mapId, operationId, request, code),
      cleanupCreate: (mapId, operationId) => repository.cleanupCreate(mapId, operationId),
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
        parameters: compileDshParameterSchema(tool.schema),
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
