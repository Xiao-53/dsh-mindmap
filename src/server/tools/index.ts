import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { sameWorkspaceKey } from '../../shared/workspace-path.ts'
import { createDshMapRepository } from '../map-repository.ts'
import { AtlasError } from '../workspace-fs.ts'
import {
  ATLAS_TOOLS,
  AtlasToolEngine,
  AtlasToolError,
  toolErrorOrRethrowCancellation,
  type AtlasToolEnv,
  type AtlasToolName,
} from './engine.ts'
import { compileDshParameterSchema } from './schemas.ts'

export { AtlasToolError }

export class DshAtlasToolError extends HarnessError {
  constructor(error: AtlasToolError) {
    super(error.message, error.code, { cause: error })
    this.name = 'AtlasToolError'
  }
}

export function registerTools(ctx: Context) {
  const engine = new AtlasToolEngine()

  function createEnv(exec: ToolExecution): AtlasToolEnv {
    const { agent } = exec
    if (!agent) throw new AtlasError('session_unavailable', '地图工具需要来源会话')
    const { session } = agent
    const policy = ctx.sandboxPolicy.resolve({ session })
    const workspaceRoot = policy.workspaceRoot
    const scope = { sessionId: agent.id, workspaceRoot }
    const repository = createDshMapRepository(ctx, scope, exec.signal, policy)
    return {
      workspaceRoot,
      readOnly: policy.mode === 'read-only',
      assertWritableWorkspace() {
        const current = ctx.sandboxPolicy.resolve({ session })
        if (!sameWorkspaceKey(current.workspaceRoot, workspaceRoot)) {
          throw new AtlasError('workspace_changed', '会话工作目录已变更，请刷新切换至当前工作目录')
        }
        if (current.mode === 'read-only') throw new AtlasError('permission_denied', '当前会话为只读')
      },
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
          agent,
          toolName,
          callId: exec.callId,
          reason,
          signal: exec.signal,
        })
        exec.signal.throwIfAborted()
        if (outcome === 'allowed-once') return true
        if (outcome === 'rejected') throw new AtlasError('approval_required', '用户已拒绝审批')
        if (outcome === 'cancelled') throw new AtlasError('approval_required', '审批已取消')
        throw new AtlasError('approval_required', '宿主审批服务不可用')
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
          try {
            const env = createEnv(exec)
            return await engine.execute(tool.name, args, env)
          } catch (e) {
            throw new DshAtlasToolError(toolErrorOrRethrowCancellation(e, exec.signal))
          }
        },
      }),
    )
  }
}
