import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReferenceInsert } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MapListing } from '../shared/map-types.ts'
import { sameWorkspaceKey } from '../shared/workspace-path.ts'
import { MapHeader } from './components/MapHeader.tsx'
import { MapLibrary } from './components/MapLibrary.tsx'
import { MapScene } from './components/MapScene.tsx'
import { MapViewport } from './components/MapViewport.tsx'
import { NodeCard } from './components/NodeCard.tsx'
import type { NoteBodyEditor } from './components/NodeEditor.tsx'
import { NodeMenu } from './components/NodeMenu.tsx'
import { NoteInspector } from './components/NoteInspector.tsx'
import { SearchOverlay } from './components/SearchOverlay.tsx'
import { readableNote } from './copy-note.ts'
import type { HostAdapter } from './host-adapter.ts'
import { useLibraryCatalog } from './hooks/useLibraryCatalog.ts'
import { useReadingController } from './hooks/useReadingController.ts'
import { nodeDestination, type HistoryDirection } from './navigation.ts'
import { referenceWorkspaceError } from './reading-controller.ts'
import type { ReferenceSnapshot } from './reference-source.ts'
import type { createReadingStore } from './register-sidebar.tsx'
import { AtlasThemeProvider, useAtlasTheme, type AtlasTheme } from './theme.ts'

export type AtlasPaneProps = PropsRuntime<'sidebar.right.pane.tab'> &
  PropsStore<ReturnType<typeof createReadingStore>> & {
    host: HostAdapter
    bodyEditor?: NoteBodyEditor
    addReference: (ref: ReferenceInsert, workspaceKey: string) => boolean
    getSessionWorkspaceKey?: () => string | undefined
  }

export function AtlasPane(props: AtlasPaneProps) {
  const { tab } = props.useTabInfo()
  const hostTheme = props.useTheme(s => s.active.colorScheme)
  const theme = useAtlasTheme(false, hostTheme)
  const catalog = useLibraryCatalog({
    host: props.host,
    sessionId: props.sessionId,
    tab,
    selectMap: props.actions.selectMap,
    getSessionWorkspaceKey: props.getSessionWorkspaceKey,
  })
  if (catalog.selected) {
    return (
      <AtlasThemeProvider value={theme}>
        <ReadingPane
          {...props}
          theme={theme.theme}
          listing={catalog.listing}
          onRefreshListing={() => catalog.refresh()}
          onSwitchWorkspace={catalog.switchWorkspace}
          restoreReading={catalog.restoreReading}
          onMap={catalog.open}
          onPageHistory={catalog.traversePages}
          onViewNavigation={catalog.clearForwardHistory}
          onLibrary={catalog.backToLibrary}
        />
      </AtlasThemeProvider>
    )
  }
  return (
    <AtlasThemeProvider value={theme}>
      <div
        className="dsh-atlas-shell"
        data-atlas-theme={theme.theme}
        style={{ position: 'relative' }}
        onMouseDownCapture={e => {
          if (e.button === 3 || e.button === 4) { e.preventDefault(); e.stopPropagation() }
        }}
        onMouseUpCapture={e => {
          if (e.button !== 3 && e.button !== 4) return
          e.preventDefault()
          e.stopPropagation()
          catalog.traversePages(e.button === 3 ? 'back' : 'forward')
        }}
        onAuxClickCapture={e => {
          if (e.button === 3 || e.button === 4) { e.preventDefault(); e.stopPropagation() }
        }}
      >
        <MapLibrary
          key={catalog.listing.library?.workspaceKey}
          listing={catalog.listing}
          loading={catalog.loading}
          error={catalog.error}
          refresh={catalog.manualRefresh}
          open={catalog.open}
          trash={catalog.page.kind === 'trash'}
          setTrash={trash => catalog.visitPage({ kind: trash ? 'trash' : 'library' })}
          cleanupCreate={catalog.cleanupCreate}
          compactRetired={catalog.compactRetired}
          recoverMap={catalog.recoverMap}
          purge={catalog.purge}
          rename={catalog.rename}
          save={catalog.saveLibrary}
        />
        {catalog.referenceFallback && (
          <div className="dsh-atlas" data-atlas-theme={theme.theme} style={{ position: 'absolute', inset: 0 }}>
            <ReferenceFallback
              reference={catalog.referenceFallback}
              message={referenceWorkspaceError}
              dismiss={catalog.dismissReference}
            />
          </div>
        )}
      </div>
    </AtlasThemeProvider>
  )
}

function ReferenceFallback({ reference, message, dismiss }: {
  reference: ReferenceSnapshot
  message?: string
  dismiss: () => void
}) {
  return (
    <aside className="reference-fallback">
      <strong>引用原文快照</strong>
      {message && <p>{message}</p>}
      <blockquote>{reference.text}</blockquote>
      <p>{reference.mapTitle} / {reference.nodeTitle}</p>
      <button className="btn" onClick={dismiss}>关闭快照</button>
    </aside>
  )
}

export type ReadingPaneProps = Pick<AtlasPaneProps, 'actions' | 'useStore'> & {
  sessionId: string
  useTabInfo: () => { tab: { visible: boolean; navigation: { revision: number; params?: unknown }; actions: { close: () => void } } }
  onLibrary: (workspaceKey?: string) => void
  onMap?: (id: string) => void
  onPageHistory?: (direction: HistoryDirection, workspaceKey: string) => void
  onViewNavigation?: () => void
  onRefreshListing?: () => Promise<MapListing | void>
  onSwitchWorkspace?: () => void
  listing?: MapListing
  restoreReading?: boolean
  theme?: AtlasTheme
} & (
  | ({ offline?: false; host: HostAdapter } & Pick<AtlasPaneProps, 'addReference' | 'getSessionWorkspaceKey' | 'bodyEditor'>)
  | { offline: true; host: Pick<HostAdapter, 'read' | 'list'> }
)

export function ReadingPane(props: ReadingPaneProps) {
  return props.offline ? <OfflineReadingPane {...props} /> : <ReadingView {...props} />
}

function OfflineReadingPane(props: ReadingPaneProps) {
  const theme = useAtlasTheme(true)
  return <AtlasThemeProvider value={theme}><ReadingView {...props} theme={theme.theme} /></AtlasThemeProvider>
}

function ReadingView(props: ReadingPaneProps) {
  const { host, sessionId, actions, useStore, useTabInfo } = props
  const { tab } = useTabInfo()
  const stored = useStore(s => s)
  const mapId = stored.selectedMapId

  const root = useRef<HTMLDivElement>(null)
  const leaveCancel = useRef<HTMLButtonElement>(null)
  const [confirmUnlock, setConfirmUnlock] = useState(false)
  const [unlocking, setUnlocking] = useState(false)

  const { controller, state, measurementsRef } = useReadingController({
    sessionId,
    offline: props.offline,
    host,
    store: stored,
    actions,
    tab,
    rootRef: root,
    externalListing: props.listing,
    restoreReading: props.restoreReading,
    onLibrary: props.onLibrary,
    onMap: props.onMap,
    onPageHistory: props.onPageHistory,
    onViewNavigation: props.onViewNavigation,
    onRefreshListing: props.onRefreshListing,
    onSwitchWorkspace: props.onSwitchWorkspace,
    addReference: props.offline ? undefined : props.addReference,
    getSessionWorkspaceKey: props.offline ? undefined : props.getSessionWorkspaceKey,
  })

  useEffect(() => {
    if (state.leaveAction) leaveCancel.current?.focus()
  }, [state.leaveAction])

  useEffect(() => {
    setConfirmUnlock(false)
    setUnlocking(false)
  }, [mapId, state.recoveryState?.canForceUnlock])

  const snapshot = state.snapshot
  const reference = state.reference
  const referenceMatches = reference && !state.referenceError &&
    snapshot?.map.id === reference.mapId && sameWorkspaceKey(snapshot.workspaceKey, reference.workspaceKey) &&
    snapshot.map.nodes.some(n => n.id === reference.nodeId)
  const reading = controller.getReading()
  const pending = controller.getPendingInsertion()
  const view = controller.getCurrentView()
  const viewLayout = state.layout?.views.find(v => v.viewId === view?.id)
  const pinnedCount = viewLayout?.nodes.filter(n => n.manual).length ?? 0
  const allPinned = !!view && view.occurrences.length > 0 && pinnedCount === view.occurrences.length
  const node = snapshot?.map.nodes.find(n => n.id === reading?.selectedNodeId)
  const menuNode = snapshot?.map.nodes.find(n => n.id === state.nodeMenu?.id)

  const wantsInspector = Boolean(snapshot && node && reading && !reading.detailHidden && !state.searchOpen)
  const [inspectorSheet, setInspectorSheet] = useState<{
    node: NonNullable<typeof node>
    viewId?: string
    scroll: number
    open: boolean
  } | undefined>()
  const inspectorCloseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const inspectorFrameA = useRef<number | undefined>(undefined)
  const inspectorFrameB = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    const clearScheduled = () => {
      if (inspectorCloseTimer.current !== undefined) {
        clearTimeout(inspectorCloseTimer.current)
        inspectorCloseTimer.current = undefined
      }
      if (inspectorFrameA.current !== undefined) {
        cancelAnimationFrame(inspectorFrameA.current)
        inspectorFrameA.current = undefined
      }
      if (inspectorFrameB.current !== undefined) {
        cancelAnimationFrame(inspectorFrameB.current)
        inspectorFrameB.current = undefined
      }
    }
    clearScheduled()
    const reduced = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    if (wantsInspector && node && reading) {
      const nextBase = { node, viewId: view?.id, scroll: reading.detailScroll }
      if (reduced || typeof requestAnimationFrame !== 'function') {
        setInspectorSheet({ ...nextBase, open: true })
      } else {
        setInspectorSheet(prev => {
          if (prev) return { ...nextBase, open: true }
          return { ...nextBase, open: false }
        })
        inspectorFrameA.current = requestAnimationFrame(() => {
          inspectorFrameA.current = undefined
          inspectorFrameB.current = requestAnimationFrame(() => {
            inspectorFrameB.current = undefined
            setInspectorSheet(prev => (prev ? { ...prev, open: true } : prev))
          })
        })
      }
      return clearScheduled
    }
    if (reduced) {
      setInspectorSheet(undefined)
      return clearScheduled
    }
    setInspectorSheet(prev => (prev ? { ...prev, open: false } : undefined))
    inspectorCloseTimer.current = setTimeout(() => {
      inspectorCloseTimer.current = undefined
      setInspectorSheet(prev => (prev && !prev.open ? undefined : prev))
    }, 380)
    return clearScheduled
  }, [wantsInspector, node?.id, view?.id])

  const inspectorNode = inspectorSheet && snapshot
    ? (snapshot.map.nodes.find(n => n.id === inspectorSheet.node.id) ?? inspectorSheet.node)
    : undefined
  const inspectorDrillDest = inspectorNode && inspectorSheet
    ? nodeDestination(inspectorNode, inspectorSheet.viewId ?? view?.id ?? '')
    : undefined

  const editorStatus = state.editorStatus
  const editorErrorCode = state.editorErrorCode
  const isReadonlyMap = editorStatus === 'readonly' || snapshot?.writable === false
  const isConflict = editorStatus === 'conflict'
  const isRecoveryRequired = editorStatus === 'recovery_required'
  const editBlocked = isReadonlyMap || isConflict || isRecoveryRequired || editorStatus === 'failed'
  const isLostMap = isConflict && ['workspace_changed', 'map_deleted'].includes(editorErrorCode)
  const canRetrySave = !isConflict && !isRecoveryRequired && !isReadonlyMap

  return (
      <div className="dsh-atlas-shell" data-atlas-theme={props.theme}>
        <div
          ref={root}
          className="dsh-atlas reading-pane"
          data-atlas-theme={props.theme}
          tabIndex={-1}
          onMouseDownCapture={e => {
            if (e.button !== 3 && e.button !== 4) return
            e.preventDefault()
            e.stopPropagation()
          }}
          onMouseUpCapture={e => {
            if (e.button !== 3 && e.button !== 4) return
            e.preventDefault()
            e.stopPropagation()
            controller.traverseHistory(e.button === 3 ? 'back' : 'forward')
          }}
          onAuxClickCapture={e => {
            if (e.button !== 3 && e.button !== 4) return
            e.preventDefault()
            e.stopPropagation()
          }}
          onPointerUpCapture={e => {
            if (e.button === 3 || e.button === 4) e.stopPropagation()
          }}
          onPointerDownCapture={e => {
            if (e.button === 3 || e.button === 4) { e.stopPropagation(); return }
            if (state.nodeMenu && !(e.target as HTMLElement).closest('.node-menu')) controller.closeNodeMenu(false)
          }}
          onKeyDown={e => {
            const mod = (e.ctrlKey || e.metaKey) && !(e.ctrlKey && e.metaKey) && !e.altKey
            const keyLower = e.key.toLowerCase()
            const isUndo = mod && !e.shiftKey && keyLower === 'z'
            const isRedo = mod && ((!e.shiftKey && keyLower === 'y') || (e.shiftKey && keyLower === 'z'))
            if (
              !props.offline &&
              (isUndo || isRedo) &&
              !state.leaveAction &&
              !e.repeat &&
              !e.nativeEvent.isComposing &&
              !(e.target as HTMLElement).closest('input,textarea,select,[contenteditable="true"],[role="dialog"]')
            ) {
              if (controller.travelHistory(isRedo)) {
                e.preventDefault()
                e.stopPropagation()
              }
              return
            }
            if ((e.ctrlKey || e.metaKey) && ['f', 'k'].includes(keyLower) && snapshot) {
              e.preventDefault()
              e.stopPropagation()
              controller.openSearch()
            }
            if (e.key === 'Escape') {
              if (state.searchOpen) {
                e.preventDefault()
                e.stopPropagation()
                controller.closeSearch()
              } else if (state.nodeMenu) {
                e.preventDefault()
                e.stopPropagation()
                controller.closeNodeMenu()
              } else if (node) {
                e.preventDefault()
                e.stopPropagation()
                if (reading?.detailHidden) controller.runInMapAction(controller.clearSelection)
                else controller.runInMapAction(controller.closeNote)
              }
            }
          }}
        >
          {snapshot && view && reading ? (
            <MapHeader
              map={snapshot.map}
              library={() => { void controller.guard(() => props.onLibrary(snapshot.workspaceKey)) }}
              onOrganize={props.offline || editBlocked ? undefined : controller.organizeLayout}
              allPinned={allPinned}
              pinnedCount={pinnedCount}
              onUnpinAll={props.offline || editBlocked ? undefined : controller.unpinAllInView}
              offline={props.offline}
              saveStatus={props.offline ? undefined : {
                state: state.isSaving
                  ? 'saving'
                  : isReadonlyMap
                    ? 'readonly'
                    : state.saveError
                      ? 'error'
                      : state.nodeDragging || state.hasDragDraft || state.editorDirty
                        ? 'unsaved'
                        : 'saved',
                detail: state.isSaving ? undefined : state.saveError || undefined,
                canRetry: canRetrySave,
                save: canRetrySave ? () => { void controller.saveLayoutNow() } : undefined,
                discard: () => {
                  void controller.discardChanges().then(done => {
                    if (done && isLostMap) props.onLibrary(snapshot.workspaceKey)
                  })
                },
                discardLabel: isLostMap ? '放弃并返回' : '放弃并重载',
                canDiscard: !isReadonlyMap && !isRecoveryRequired && (state.editorDirty || state.hasDragDraft || !!state.saveError),
                reload: isReadonlyMap ? () => { void controller.load() } : undefined,
                unlock: isRecoveryRequired && state.recoveryState?.canForceUnlock ? controller.forceUnlock : undefined,
                cleanupAssets: !props.offline && 'cleanupOrphanAssets' in host && host.cleanupOrphanAssets
                  ? controller.cleanupAssets
                  : undefined,
              }}
              exportMap={props.offline ? undefined : () => { void controller.exportOfflineMap(reading.viewId) }}
              view={view}
              maps={state.listing.maps.filter(m => !state.listing.library?.data.deletedMapIds?.includes(m.id))}
              selectMap={controller.chooseMap}
              navigate={id => { controller.runInMapAction(() => controller.navigate(id)) }}
              search={controller.openSearch}
              refresh={controller.refresh}
            />
          ) : props.offline ? null : (
            <header className="map-header">
              <div className="head-top">
                <h1>思维导图</h1>
                <button className="btn" onClick={() => props.onLibrary(snapshot?.workspaceKey)}>← 全部导图</button>
                <button className="btn" onClick={controller.refreshAndSelectFirst}>刷新</button>
                <button className="btn" aria-label="关闭地图页签" onClick={() => { void controller.guard(tab.actions.close) }}>
                  ×
                </button>
              </div>
              {state.listing.maps.length > 0 && (
                <select aria-label="选择地图" value={mapId ?? ''} onChange={e => controller.chooseMap(e.target.value)}>
                  {!mapId && <option value="">选择地图</option>}
                  {state.listing.maps.map(m => (
                    <option key={m.id} value={m.id}>{m.title}</option>
                  ))}
                </select>
              )}
            </header>
          )}
          {snapshot?.diagnostics?.map(d => <p className="status-region" key={d.path}>{d.path}：{d.message}</p>)}
          {!props.offline && state.leaveAction && (
            <div className="editor-exit-backdrop">
              <section
                className="editor-exit-dialog"
                role="dialog"
                aria-modal="true"
                aria-label="处理未保存修改"
                onKeyDown={e => {
                  if (e.key === 'Escape' && !state.leaving) { e.preventDefault(); e.stopPropagation(); controller.cancelLeave() }
                  if (e.key === 'Tab') {
                    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
                    const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
                    e.preventDefault()
                    buttons[(i + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus()
                  }
                }}
              >
                <h3>修改尚未保存</h3>
                <p>{state.saveError || '当前副本已保留。'}</p>
                <div className="editor-actions">
                  {canRetrySave && (
                    <button
                      className="btn"
                      disabled={state.leaving}
                      onClick={() => { void controller.retryLeave() }}
                    >
                      重试保存并继续
                    </button>
                  )}
                  <button
                    className="btn"
                    disabled={state.leaving}
                    onClick={() => { void controller.discardAndLeave() }}
                  >
                    {isLostMap ? '放弃并返回' : '放弃修改并继续'}
                  </button>
                  <button
                    className="btn"
                    ref={leaveCancel}
                    disabled={state.leaving}
                    onClick={controller.cancelLeave}
                  >
                    保留并取消离开
                  </button>
                </div>
              </section>
            </div>
          )}
          {(state.error || state.watchError) && (
            <div className="status-region" role="status">
              {state.error && <p>{snapshot ? '外部更新无效，正在阅读最近有效版本。' : '地图读取失败。'} {state.error}</p>}
              {state.watchError && <p>{state.watchError}</p>}
              <button className="btn" onClick={() => { void controller.load() }}>重新读取</button>
              {!props.offline && state.recoveryState?.canForceUnlock && (!confirmUnlock ? (
                <button className="btn" disabled={unlocking} onClick={() => setConfirmUnlock(true)}>
                  解除异常锁定（保留当前磁盘内容）
                </button>
              ) : (
                <button
                  className="btn"
                  disabled={unlocking}
                  onClick={() => {
                    setUnlocking(true)
                    void controller.forceUnlock().finally(() => {
                      setUnlocking(false)
                      setConfirmUnlock(false)
                    })
                  }}
                >
                  {unlocking ? '正在解除锁定…' : '确认解除异常锁定'}
                </button>
              ))}
            </div>
          )}
          <div className="content-area">
            {snapshot && view && viewLayout && reading ? (
              <MapViewport
                key={view.id}
                onClearSelection={() => { if (reading.selectedNodeId) controller.runInMapAction(controller.clearSelection) }}
                centerNodeId={view.centerNodeId}
                inspectorInset={wantsInspector ? state.inspectorWidth + 16 : 0}
                camera={reading.cameras[view.id]}
                onCamera={camera => controller.setCamera(view.id, camera)}
                layout={viewLayout}
                heights={state.heights}
                phase={state.phase}
                exitMotion={state.exitMotion}
              >
                <MapScene
                  map={snapshot.map}
                  view={view}
                  layout={viewLayout}
                  heights={state.heights}
                  selected={reading.selectedNodeId}
                  dragging={state.nodeDragging}
                  locked={state.phase !== 'idle'}
                  onMove={props.offline || !['readonly', 'conflict', 'recovery_required'].includes(editorStatus ?? '') ? controller.moveNode : undefined}
                  onCommit={controller.commitDrag}
                  onDragStart={controller.startDrag}
                  onDragEnd={controller.endDrag}
                  onMenu={props.offline ? undefined : controller.openNodeMenu}
                  onSelect={id => { controller.runInMapAction(() => controller.selectNode(id)) }}
                  onNote={id => { controller.runInMapAction(() => controller.openNodeDetail(id)) }}
                  onOpen={controller.openNode}
                />
              </MapViewport>
            ) : (
              <div className="empty-state" aria-live="polite">
                {state.loading ? '正在读取地图…' : state.error ? '修正文件或权限后重试。' : (
                  <>
                    工作区暂无有效思维导图。
                    <br />将 map.json 与 Markdown 笔记放入 dsh-knowledge-maps/&lt;mapId&gt;/ 后刷新。
                  </>
                )}
                {state.listing.diagnostics.length > 0 && (
                  <details>
                    <summary>未载入的目录（{state.listing.diagnostics.length}）</summary>
                    {state.listing.diagnostics.map(d => <p key={d.path}>{d.path}：{d.message}</p>)}
                  </details>
                )}
              </div>
            )}
            {snapshot && inspectorSheet && inspectorNode && reading && (
              <NoteInspector
                snapshot={snapshot}
                editSession={props.offline ? undefined : state.editor}
                bodyEditor={props.offline ? undefined : props.bodyEditor}
                viewId={inspectorSheet.viewId ?? view?.id}
                node={inspectorNode}
                pinned={Boolean(viewLayout?.nodes.find(n => n.nodeId === inspectorNode.id)?.manual)}
                canTogglePin={!props.offline && snapshot?.writable !== false && !editBlocked && state.phase === 'idle'}
                onTogglePin={props.offline ? undefined : () => controller.togglePinNode(inspectorNode.id)}
                open={inspectorSheet.open}
                onTransitionEnd={() => {
                  if (inspectorCloseTimer.current !== undefined) {
                    clearTimeout(inspectorCloseTimer.current)
                    inspectorCloseTimer.current = undefined
                  }
                  setInspectorSheet(prev => (prev && !prev.open ? undefined : prev))
                }}
                onEnterSubgraph={inspectorDrillDest ? () => controller.enterSubgraphFromInspector(inspectorNode.id, inspectorDrillDest) : undefined}
                width={state.inspectorWidth}
                onWidth={controller.setInspectorWidth}
                scroll={inspectorSheet.open ? reading.detailScroll : inspectorSheet.scroll}
                onScroll={top => controller.setDetailScroll(inspectorNode.id, view?.id, top)}
                onSelectNeighbor={id => { controller.runInMapAction(() => controller.focusNodeInView(id)) }}
                onClose={() => { controller.runInMapAction(controller.closeNote) }}
                onFinishEdit={finish => { controller.runInMapAction(finish) }}
                onInsert={props.offline ? undefined : selection => controller.insert(selection)}
                onPlotReference={props.offline ? undefined : visual =>
                  controller.insert({ text: visual.plainText, before: '', after: '' }, inspectorNode.id, 'plot', visual)}
                onPositionReference={props.offline ? undefined : (anchor, text) =>
                  controller.insert({ text, before: '', after: '' }, inspectorNode.id, 'note-position', undefined, anchor)}
                offline={props.offline}
                onRetry={!props.offline && pending ? controller.retryPendingInsert : undefined}
                notify={controller.notify}
                reference={referenceMatches && reference.nodeId === inspectorNode.id ? reference : undefined}
              />
            )}
            {state.searchOpen && snapshot && (
              <SearchOverlay
                snapshot={snapshot}
                close={controller.closeSearch}
                choose={result => {
                  controller.runInMapAction(() => controller.navigate(result.viewId, result.nodeId))
                }}
              />
            )}
            {!props.offline && state.nodeMenu && menuNode && reading && (
              <NodeMenu
                x={state.nodeMenu.x}
                y={state.nodeMenu.y}
                add={() => {
                  controller.insert(
                    { text: readableNote(menuNode.title, menuNode.summary, snapshot?.notes[menuNode.id] ?? ''), before: '', after: '' },
                    menuNode.id,
                    'node',
                  )
                  controller.closeNodeMenu()
                }}
                close={controller.closeNodeMenu}
              />
            )}
            {state.notice && (
              <div className={`notice ${state.noticeFading ? 'is-fading' : ''}`} role="status">
                <span>{state.notice}</span>
                <button aria-label="关闭提示" onClick={controller.dismissNotice}>×</button>
              </div>
            )}
            {state.pendingAutoOpen && (
              <div className="status-region" role="status">
                <span>AI 已完成导图更新。</span>
                <button className="btn" onClick={controller.acceptPendingAutoOpen}>查看更新</button>
                <button className="btn" onClick={controller.dismissPendingAutoOpen}>忽略</button>
              </div>
            )}
            {reference && !referenceMatches && (
              <ReferenceFallback reference={reference} message={state.referenceError} dismiss={controller.dismissReference} />
            )}
          </div>
          <div ref={measurementsRef} className="measure-nodes" aria-hidden="true">
            {snapshot?.map.views.flatMap(v =>
              v.occurrences.map(o => (
                <NodeCard
                  key={`${v.id}/${o.nodeId}`}
                  measure
                  node={snapshot.map.nodes.find(n => n.id === o.nodeId)!}
                  viewId={v.id}
                  layout={snapshot.layout?.views.find(x => x.viewId === v.id)?.nodes.find(n => n.nodeId === o.nodeId)}
                />
              )),
            )}
          </div>
        </div>
      </div>
  )
}
