import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { sessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { sameWorkspaceKey, workspaceComparisonKey } from '../shared/workspace-path.ts'
import type { ATLAS_KIND as AtlasKindType } from './register-sidebar.tsx'

const ATLAS_KIND: typeof AtlasKindType = 'dsh-mindmap'

const completedListeners = new Set<(workspaceKey: string) => void>()
export function onCompletedMapChange(listener: (workspaceKey: string) => void): () => void {
  completedListeners.add(listener)
  return () => { completedListeners.delete(listener) }
}
const notifyCompletedChange = (workspaceKey: string) => {
  for (const listener of completedListeners) {
    try { listener(workspaceKey) } catch { /* ignore listener failure */ }
  }
}

// 订阅当前会话的实时工具结果；历史加载、预览、失败和其他会话均不触发打开。
export function registerCompletedMapNavigation(ctx: Context): void {
  ctx.effect(() => {
    const sessions = ctx.sessions as unknown as ISessions | undefined
    if (!sessions || typeof sessions.binding !== 'function' || typeof sessions.list?.subscribe !== 'function' || !ctx.sidebarRight?.mounted) {
      ctx.logger?.warn?.('会话事件服务不可用，跳过导图自动打开监听')
      return () => {}
    }
    const openedBySession = new WeakMap<SessionBinding, Set<string>>()
    let owner: SessionBinding | undefined
    let unsubscribe = () => {}
    const bind = () => {
      const id = ctx.sidebarRight.mounted.getSnapshot()
      const binding = id ? sessions.binding(id) : undefined
      if (binding === owner) return
      unsubscribe(); owner = binding
      const source = binding?.eventSource
      if (!binding || !source || typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function') {
        unsubscribe = () => {}
        return
      }
      const { sessionId } = binding
      let revision = source.getSnapshot().revision
      const calls = new Map<string, { name: string; sessionId: string; workspaceKey: string }>()
      const opened = openedBySession.get(binding) ?? new Set<string>()
      openedBySession.set(binding, opened)
      unsubscribe = source.subscribe(() => {
        try {
          const window = source.getSnapshot()
          if (!window || window.revision === revision) return
          revision = window.revision
          // 只在实时调用时记录目录，历史窗口无法还原当时的工作树。
          if (window.change.kind === 'replace') calls.clear()
          if (window.change.kind !== 'append' || sessions.binding(sessionId) !== binding ||
              ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return
          for (const entry of window.change.entries) {
            if (entry.type !== 'event') continue
            const event = entry.event
            if (event.type === 'tool/call') {
              const { callId, name } = event.data
              if (name !== 'atlas_create' && name !== 'atlas_apply' && name !== 'atlas_cleanup_create') continue
              const workspaceKey = sessionDirectory(sessions, sessionId)
              if (workspaceKey) {
                calls.set(callId, { name, sessionId, workspaceKey })
                while (calls.size > 256) calls.delete(calls.keys().next().value!)
              }
              continue
            }
            if (event.type !== 'tool/result') continue
            const { message, error } = event.data
            const call = calls.get(message.toolCallId)
            calls.delete(message.toolCallId)
            if (!call || call.sessionId !== sessionId || message.isError || error ||
                !sameWorkspaceKey(call.workspaceKey, sessionDirectory(sessions, sessionId))) continue
            const { workspaceKey } = call
            for (const block of message.content) {
              if (block.type !== 'text') continue
              let result
              try {
                result = JSON.parse(block.text)
              } catch { continue }
              if (result?.status !== 'success') continue
              notifyCompletedChange(workspaceKey)
              if (call.name === 'atlas_cleanup_create') break
              const { mapId, operationId } = result
              if (typeof mapId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(mapId) ||
                  typeof operationId !== 'string' || !operationId.trim()) continue
              const key = JSON.stringify([workspaceComparisonKey(workspaceKey), operationId])
              if (opened.has(key)) break
              opened.add(key)
              if (opened.size > 256) opened.delete(opened.values().next().value!)
              try { ctx.sidebarRight.openTab(ATLAS_KIND, { params: { mapId, workspaceKey, autoOpen: true } }) }
              catch (error) { ctx.logger?.warn?.('导图已保存，但自动打开失败', error) }
              break
            }
          }
        } catch (error) {
          ctx.logger?.warn?.('解析导图工具事件流失败', error)
        }
      })
    }
    const unmount = ctx.sidebarRight.mounted.subscribe(bind)
    const unlist = sessions.list.subscribe(bind)
    bind()
    return () => { unmount(); unlist(); unsubscribe() }
  })
}
