import type { ReferenceInsert } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ReferenceSnapshot } from './reference-source.ts'
import { referenceInsert } from './reference-source.ts'
export interface PendingInsertion {
  snapshot: ReferenceSnapshot
  sessionId: string
}
export function insertPending(
  pending: PendingInsertion,
  target: {
    sessionId: string
    alive: boolean
    insert: (ref: ReferenceInsert, workspaceKey: string) => boolean
  },
): { ok: boolean; pending?: PendingInsertion; message: string } {
  const { snapshot } = pending
  const kind = snapshot.kind === 'plot' ? '图块引用' : snapshot.kind === 'note-position' ? '正文位置引用' : snapshot.kind === 'node' ? '节点引用' : '选文'
  if (!target.alive || target.sessionId !== pending.sessionId)
    return {
      ok: false,
      pending,
      message: `原会话已切换或关闭。${kind}已保留，请回到原会话和原工作目录后手动重试。`,
    }
  try {
    if (target.insert(referenceInsert(snapshot), snapshot.workspaceKey))
      return { ok: true, message: `${kind}已加入输入框，请自行编辑并发送。` }
  } catch {
    /* 宿主拒绝时保留原文与原会话，不向其他会话兜底。 */
  }
  return {
    ok: false,
    pending,
    message: `输入框暂不可写或会话工作目录已变更。${kind}已保留，请回到原会话和原工作目录后手动重试。`,
  }
}
