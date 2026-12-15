import { NeighborPills } from './NeighborPills.tsx'
import { NodeEditor, type NoteBodyEditor, type NoteViewport, type NoteViewportAnchor } from './NodeEditor.tsx'
import type { EditSession } from '../edit-session.ts'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KnowledgeNode, MapSnapshot } from '../../shared/map-types.ts'
import type { NoteAnchor } from '../../shared/note-position.ts'
import { captureSelection, copyFormulaSelection } from '../selection.ts'
import type { SelectionSnapshot } from '../selection.ts'
import { readableNote, copyNote } from '../copy-note.ts'
import { focusNotePosition, focusPlotReference, highlightReference } from '../reference-navigation.ts'
import type { ReferenceSnapshot } from '../reference-source.ts'
import { referenceContentDigest } from '../reference-source.ts'
import type { SafeThemedSvgArtifact } from '../../shared/note-visual.ts'
export function NoteInspector({
  snapshot,
  editSession, bodyEditor, viewId,
  node,
  scroll,
  onScroll,
  onClose,
  onSelectNeighbor,
  onFinishEdit,
  onInsert,
  onPlotReference,
  onPositionReference,
  onRetry,
  notify,
  reference,
  open = true,
  onTransitionEnd,
  onEnterSubgraph,
  pinned, canTogglePin, onTogglePin,
  offline, width = 320, onWidth,
}: {
  editSession?: EditSession
  bodyEditor?: NoteBodyEditor
  viewId?: string
  snapshot: MapSnapshot
  node: KnowledgeNode
  scroll: number
  onScroll: (top: number) => void
  onSelectNeighbor?: (nodeId: string) => void
  onClose: () => void
  onFinishEdit?: (finish: () => void) => void
  onInsert?: (selection: SelectionSnapshot) => void
  onPlotReference?: (visual: SafeThemedSvgArtifact) => void
  onPositionReference?: (anchor: NoteAnchor, text: string) => void
  onRetry?: () => void
  notify: (text: string) => void
  reference?: ReferenceSnapshot
  open?: boolean
  onTransitionEnd?: () => void
  onEnterSubgraph?: () => void
  pinned?: boolean
  canTogglePin?: boolean
  onTogglePin?: () => void
  width?: number
  onWidth?: (width: number) => void
  offline?: boolean
}) {
  const view = snapshot.map.views.find(v => v.id === viewId)
  const [editing, setEditing] = useState(false)
  const canEdit = !offline && !!editSession && !!bodyEditor && !!viewId && snapshot.writable !== false
  const inlineEditor = canEdit && editing
  const canInsert = !!onInsert && !offline
  const editBlocked = editSession && ['readonly', 'conflict', 'recovery_required'].includes(editSession.status)
  const readable = useRef<HTMLDivElement>(null)
  const scrollable = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const resize = useRef<{ x: number; width: number } | undefined>(undefined)
  const [popup, setPopup] = useState({ x: 12, y: 60 })
  const [menu, setMenu] = useState(false)
  const [referenceFallback, setReferenceFallback] = useState(false)
  const viewport = useRef<NoteViewport | undefined>(undefined)
  const toggleScroll = useRef<{ top: number; anchor?: NoteViewportAnchor } | undefined>(undefined)
  const markdown = snapshot.notes[node.id] ?? ''
  useLayoutEffect(() => {
    if (open) close.current?.focus({ preventScroll: true })
  }, [node.id, open])
  useEffect(() => {
    setEditing(false)
    setMenu(false)
    setReferenceFallback(false)
  }, [node.id, viewId])
  useEffect(() => {
    if (!open) setMenu(false)
  }, [open])
  useLayoutEffect(() => {
    if (scrollable.current) {
      scrollable.current.scrollTop = toggleScroll.current?.top ?? scroll
      const anchor = toggleScroll.current?.anchor
      if (anchor) viewport.current?.restore(scrollable.current, anchor)
    }
    toggleScroll.current = undefined
  }, [node.id, scroll, inlineEditor])
  const toggleEdit = (enable: boolean) => {
    const scroller = scrollable.current
    if (scroller) toggleScroll.current = { top: scroller.scrollTop, anchor: viewport.current?.capture(scroller) }
    setEditing(enable)
  }
  const updateSelectionMenu = () => {
    const area = readable.current
    if (!area || !canInsert || inlineEditor) {
      setMenu(false)
      return false
    }
    const selection = area.ownerDocument.getSelection()
    const selected = captureSelection(area, selection)
    const rect = selected && selection?.getRangeAt(0).getBoundingClientRect?.()
    const box = area.getBoundingClientRect()
    const visible = !!selected && (!rect || (rect.bottom >= box.top && rect.top <= box.bottom))
    if (visible && rect) {
      setPopup({
        x: Math.max(8, Math.min(rect.left - box.left, box.width - 145)),
        y: Math.max(8, Math.min(rect.bottom - box.top + 6, box.height - 48)),
      })
    }
    setMenu(visible)
    return visible
  }
  useEffect(() => {
    const document = readable.current?.ownerDocument
    updateSelectionMenu()
    document?.addEventListener('selectionchange', updateSelectionMenu)
    return () => document?.removeEventListener('selectionchange', updateSelectionMenu)
  }, [node.id, canInsert, markdown, inlineEditor])
  const previousReference = useRef(reference)
  useEffect(() => {
    if (reference !== previousReference.current && reference && inlineEditor)
      onFinishEdit?.(() => toggleEdit(false))
    previousReference.current = reference
  }, [reference, inlineEditor, onFinishEdit])
  useEffect(() => {
    if (!reference || reference.kind === 'node' || reference.nodeId !== node.id || !readable.current || inlineEditor) {
      setReferenceFallback(false)
      return
    }
    if (reference.kind === 'plot') {
      const area = readable.current
      const frame = requestAnimationFrame(() => setReferenceFallback(!focusPlotReference(area, reference, markdown)))
      return () => cancelAnimationFrame(frame)
    }
    if (reference.kind === 'note-position') {
      const controller = new AbortController()
      setReferenceFallback(false)
      void focusNotePosition(readable.current, reference, markdown, controller.signal).then(found => {
        if (!controller.signal.aborted) setReferenceFallback(!found)
      })
      return () => controller.abort()
    }
    setReferenceFallback(false)
    const digest = referenceContentDigest(snapshot, node)
    if (
      digest !== reference.noteDigest ||
      !highlightReference(readable.current, reference)
    )
      notify('来源正文已变化或选文无法唯一定位；已定位节点，引用原文保持不变。')
  }, [reference, node.id, snapshot.fingerprint, inlineEditor, markdown])
  return (
    <aside
      ref={readable}
      className={`inspector${open ? ' open' : ''} inspector-inline${canEdit ? ' inspector-editable' : ''}`}
      style={{ width }}
      aria-label={`${node.title} 的笔记`}
      aria-hidden={open ? undefined : true}
      onTransitionEnd={e => {
        if (!open && e.target === e.currentTarget && e.propertyName === 'transform') onTransitionEnd?.()
      }}
      onCopy={e => copyFormulaSelection(e.currentTarget, e.nativeEvent)}
      onContextMenu={e => {
        if ((e.target as HTMLElement).closest('textarea,input,button,[contenteditable="true"],.note-live-editor')) return
        if (updateSelectionMenu()) e.preventDefault()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && menu) {
          e.preventDefault()
          e.stopPropagation()
          setMenu(false)
          readable.current?.focus({ preventScroll: true })
        }
      }}
    >
      <div className="inspector-resize" role="separator" aria-label="调整笔记宽度" aria-orientation="vertical" aria-valuenow={width} tabIndex={0}
        onPointerDown={e => { if (e.button !== 0) return; e.preventDefault(); e.stopPropagation(); resize.current = { x: e.clientX, width }; e.currentTarget.setPointerCapture(e.pointerId) }}
        onPointerMove={e => { if (!resize.current) return; const limit = (readable.current?.parentElement?.clientWidth ?? 360)-32; onWidth?.(Math.max(Math.min(260, limit), Math.min(limit, resize.current.width+resize.current.x-e.clientX))) }}
        onPointerUp={e => { resize.current = undefined; if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId) }}
        onPointerCancel={() => { resize.current = undefined }}
        onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); const limit = (readable.current?.parentElement?.clientWidth ?? 360)-32; onWidth?.(Math.max(Math.min(260, limit), Math.min(limit, width+(e.key === 'ArrowLeft' ? 20 : -20)))) } }} />
      <header className="inspector-head">
        <div className="inspector-flag">
          <span className="inspector-flag-title">
            <span>节点详情</span>
            {!offline && (
              <button
                type="button"
                className={`inspector-pin-btn${pinned ? ' is-pinned' : ''}`}
                aria-pressed={Boolean(pinned)}
                aria-label={pinned ? '取消固定节点位置' : '固定节点位置'}
                title={pinned ? '已固定位置（整理与更新不移动），点击取消固定' : '固定此节点当前位置（整理与更新不移动）'}
                disabled={!canTogglePin || !onTogglePin}
                onClick={onTogglePin}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path fill={pinned ? 'currentColor' : 'none'} d="M7 3h10l-1.5 3 .5 5 2 2q1 1 1 3H5q0-2 1-3l2-2 .5-5Z"/>
                  <path d="M12 16v6"/>
                </svg>
              </button>
            )}
          </span>
          <div className="inspector-flag-actions">
            {onEnterSubgraph && (
              <button
                type="button"
                className="inspector-drill-btn"
                onClick={onEnterSubgraph}
                title="进入内部思维导图"
              >
                进入子图 →
              </button>
            )}
            <button ref={close} aria-label="关闭笔记" onClick={onClose}>
              ×
            </button>
          </div>
        </div>
      </header>
      <div
        ref={scrollable}
        className="inspector-body"
        tabIndex={0}
        onScroll={(e) => {
          onScroll(e.currentTarget.scrollTop)
          if (menu) updateSelectionMenu()
        }}
        onKeyDown={(e) => {
          if (!canInsert || (e.target as HTMLElement).closest('textarea,input,button,[contenteditable="true"],.note-live-editor')) return
          if (((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') && updateSelectionMenu()) e.preventDefault()
        }}
      >
        {view && onSelectNeighbor && <NeighborPills map={snapshot.map} view={view} nodeId={node.id} onSelect={onSelectNeighbor} />}
        <NodeEditor key={node.id} session={editSession} editor={bodyEditor} viewport={viewport} node={node} snapshot={snapshot} viewId={viewId} editing={inlineEditor}
          onPlotReference={onPlotReference} onPositionReference={onPositionReference} onSelectionReference={onInsert}/>
        {referenceFallback && (reference?.kind === 'plot' || reference?.kind === 'note-position') && <details className="note-plot" open>
          <summary>{reference.kind === 'plot' ? '图块已变化或无法定位 · 引用快照' : '正文位置无法确认，请重新选点 · 引用快照'}</summary>
          <pre>{reference.text}</pre>
        </details>}
      </div>
      <div className="detail-footer">
        <button className="btn" onClick={() => { void copyNote(readableNote(node.title, node.summary, markdown)).then(result => notify(result.message)) }}>复制内容</button>
        {canEdit && <button className="btn" aria-pressed={inlineEditor} disabled={!editing && editBlocked} onClick={() => {
          if (editing) {
            const finish = () => toggleEdit(false)
            if (onFinishEdit) onFinishEdit(finish)
            else if (editSession?.finishInput()) {
              void editSession.save()
              finish()
            } else if (editSession) {
              notify(editSession.message || '节点标题不能为空，请补填标题后再完成编辑。')
            }
          } else {
            setMenu(false)
            window.getSelection()?.removeAllRanges()
            toggleEdit(true)
          }
        }}>{inlineEditor ? '完成' : '编辑'}</button>}
        {onRetry && <button className="btn" onClick={onRetry}>重试加入提问框</button>}
      </div>
      {menu && canInsert && (
        <div className="selection-menu selection-popup" style={{ left: popup.x, top: popup.y }} role="toolbar" aria-label="选文操作" onMouseDown={e => e.preventDefault()}>
          <button type="button" onClick={() => {
            const area = readable.current
            const selection = area?.ownerDocument.getSelection()
            const current = area && captureSelection(area, selection)
            setMenu(false)
            selection?.removeAllRanges()
            if (current) onInsert?.(current)
          }}>添加到正文</button>
        </div>
      )}
    </aside>
  )
}
