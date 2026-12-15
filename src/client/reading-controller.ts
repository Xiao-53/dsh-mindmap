import type { ReferenceInsert } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import {
  fillLayout,
  nodeHeight,
  organizeViewLayout,
  relayoutViewPartial,
  type Heights,
  type PartialRelayoutOptions,
} from '../shared/layout.ts'
import { planLegacyMapMigration } from '../shared/legacy-migrate.ts'
import type { MapLayout, MapListing, MapSnapshot, ViewLayout } from '../shared/map-types.ts'
import { collectLocalImageHrefs, noteVisuals } from '../shared/note-markdown.ts'
import type { NoteAnchor } from '../shared/note-position.ts'
import { isValidNormalizedPlot, type SafeThemedSvgArtifact } from '../shared/note-visual.ts'
import { sameWorkspaceKey, workspaceComparisonKey } from '../shared/workspace-path.ts'
import { editSession, type EditSession } from './edit-session.ts'
import { downloadHtml } from './export-html.ts'
import type { HostAdapter } from './host-adapter.ts'
import { insertPending, type PendingInsertion } from './insert-reference.ts'
import {
  focusNodeReading,
  historyReading,
  NavigationTransition,
  nodeDestination,
  recordReadingNavigation,
  targetReading,
  viewPath,
  type HistoryDirection,
} from './navigation.ts'
import {
  initialReading,
  readingKey,
  reconcileReading,
  type Camera,
  type ReadingState,
  type ReadingStore,
} from './reading-state.ts'
import { resolveReference } from './reference-navigation.ts'
import { referenceContentDigest, type ReferenceSnapshot } from './reference-source.ts'
import { SnapshotLoader } from './refresh-map.ts'
import type { AtlasNavigation } from './register-sidebar.tsx'
import type { SelectionSnapshot } from './selection.ts'

export type ReadingHost = Pick<HostAdapter, 'read' | 'list'> &
  Partial<
    Pick<
      HostAdapter,
      | 'watch'
      | 'cleanupOrphanAssets'
      | 'readResources'
      | 'migrateLegacy'
      | 'readIfChanged'
      | 'recoverMap'
      | 'commitEdit'
      | 'editStatus'
    >
  >

export interface ReadingStoreActions {
  selectMap: (id: string) => void
  setReading: (key: string, value: ReadingState) => void
  setPending: (key: string, value: PendingInsertion | undefined) => void
  setCamera: (key: string, seed: ReadingState, viewId: string, camera: Camera) => void
}

export interface ReadingTabInfo {
  visible: boolean
  navigation: { revision: number; params?: unknown }
}

export const referenceWorkspaceError = '引用来源与当前工作区不符或无法核实，已保留原文快照。'

export function matchesNavigationWorkspace(
  params: AtlasNavigation,
  sidebar: string | undefined,
  live: string | undefined,
): boolean {
  const source = params.reference?.workspaceKey ?? params.workspaceKey
  if (!params.autoOpen && !params.reference && params.workspaceKey === undefined) return true
  return sameWorkspaceKey(source, sidebar) && sameWorkspaceKey(source, live) &&
    (params.workspaceKey === undefined || sameWorkspaceKey(source, params.workspaceKey)) &&
    (!params.reference || !params.mapId || params.reference.mapId === params.mapId)
}

export interface RecoveryPromptState {
  canForceUnlock: boolean
  message: string
  affectedPaths?: string[]
  workspaceKey: string
}

export interface LayoutDragDraft {
  layout: MapLayout
  base: MapSnapshot
  viewId: string
  revision: number
}

export interface ReadingControllerCallbacks {
  onLibrary: (workspaceKey?: string) => void
  onMap?: (id: string) => void
  onPageHistory?: (direction: HistoryDirection, workspaceKey: string) => void
  onViewNavigation?: () => void
  onRefreshListing?: () => Promise<MapListing | void>
  onSwitchWorkspace?: () => void
  addReference?: (ref: ReferenceInsert, workspaceKey: string) => boolean
  getSessionWorkspaceKey?: () => string | undefined
  getViewportRect?: () => { width: number; height: number; left: number; top: number }
  getActiveElement?: () => Element | null
  restoreFocusElement?: (element: HTMLElement | null) => void
  queryNodeElement?: (nodeId: string) => HTMLElement | null
  focusRoot?: () => void
  prefersReducedMotion?: () => boolean
}

export interface ReadingControllerOptions {
  sessionId: string
  offline?: boolean
  host: ReadingHost
  actions: ReadingStoreActions
  callbacks: ReadingControllerCallbacks
  initialStore?: ReadingStore
  initialMapId?: string
  initialTab?: ReadingTabInfo
  initialListing?: MapListing
  initialRestoreReading?: boolean
}

export interface ReadingControllerSnapshot {
  listing: MapListing
  snapshot?: MapSnapshot
  loading: boolean
  isSaving: boolean
  error: string
  watchError: string
  saveError: string
  recoveryState?: RecoveryPromptState
  leaveAction?: () => void
  leaving: boolean
  editor?: EditSession
  editorStatus?: EditSession['status']
  editorErrorCode: string
  editorDirty: boolean
  editorUncertain: boolean
  editorVersion: number
  heights: Heights
  measuredSignature: string
  contentSignature: string
  layout?: MapLayout
  hasDragDraft: boolean
  nodeDragging: boolean
  phase: 'idle' | 'out' | 'in'
  exitMotion?: { ratio: number; x: number; y: number }
  searchOpen: boolean
  inspectorWidth: number
  reference?: ReferenceSnapshot
  referenceError?: string
  pendingAutoOpen?: { mapId: string; workspaceKey: string }
  nodeMenu?: { id: string; x: number; y: number }
  notice: string
  noticeFading: boolean
  noticeRevision: number
}

function safeFileAddress(sessionId: string, relativePath: string): string {
  try {
    return fileAddressFor(sessionId, undefined, relativePath)
  } catch {
    return relativePath
  }
}

type BeforeUnloadTarget = Pick<Window, 'addEventListener' | 'removeEventListener'>

const activeControllers = new Set<ReadingController>()
let unloadListenerTarget: BeforeUnloadTarget | undefined
let unloadListenerAttached = false

const handleBeforeUnload = (event: Event) => {
  for (const controller of activeControllers) {
    if (controller.hasUnsavedChanges()) {
      event.preventDefault()
      ;(event as BeforeUnloadEvent).returnValue = ''
      return
    }
  }
}

function syncBeforeUnload() {
  const target: BeforeUnloadTarget | undefined =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? window
      : undefined
  let anyDirty = false
  for (const controller of activeControllers) {
    if (controller.hasUnsavedChanges()) {
      anyDirty = true
      break
    }
  }
  if (unloadListenerAttached && (!anyDirty || unloadListenerTarget !== target)) {
    unloadListenerTarget?.removeEventListener('beforeunload', handleBeforeUnload)
    unloadListenerAttached = false
    unloadListenerTarget = undefined
  }
  if (anyDirty && target && !unloadListenerAttached) {
    target.addEventListener('beforeunload', handleBeforeUnload)
    unloadListenerAttached = true
    unloadListenerTarget = target
  }
}

/** 关闭指定 DSH 侧栏会话时，将尚未提交的拖拽布局刷入 EditSession 并解除该会话的 beforeunload 挂起。 */
export function closeReadingControllers(sessionId: string): void {
  for (const controller of [...activeControllers]) {
    if (controller.sessionId === sessionId) {
      controller.closeSession()
    }
  }
  syncBeforeUnload()
}

/** 卸载客户端插件时销毁全部活跃阅读控制器并清理全局 beforeunload 监听。 */
export function disposeReadingControllers(): void {
  for (const controller of [...activeControllers]) {
    controller.dispose()
  }
  activeControllers.clear()
  syncBeforeUnload()
}

/** 彻底删除某张导图时清理仍持有该图拖拽草稿的阅读控制器状态。 */
export function dropReadingSession(workspaceKey: string, mapId: string): void {
  const targetWs = workspaceComparisonKey(workspaceKey)
  for (const controller of activeControllers) {
    controller.dropDraftForMap(targetWs, mapId)
  }
  syncBeforeUnload()
}

/**
 * 框架无关深模块：统一协调导图读取、外部刷新、编辑会话（EditSession）、
 * 单源拖拽布局草稿、视图切换/防抖面板、引用跳转与离开守卫。
 */
export class ReadingController {
  readonly sessionId: string
  readonly offline: boolean
  readonly host: ReadingHost
  private actions: ReadingStoreActions
  private callbacks: ReadingControllerCallbacks

  private listeners = new Set<() => void>()
  private lifetime = new AbortController()
  private disposed = false

  // 外部同步输入
  private store: ReadingStore
  private mapId?: string
  private visible: boolean
  private navRevision: number
  private hasExternalListing: boolean
  private latestReading?: ReadingState

  // 文档、编辑与恢复状态
  private listing: MapListing
  private snapshot?: MapSnapshot
  private loading = true
  private isSaving = false
  private error = ''
  private watchError = ''
  private saveError = ''
  private recoveryState?: RecoveryPromptState
  private leaveAction?: () => void
  private leaving = false
  private editor?: EditSession
  private unsubscribeEditor?: () => void
  private editorVersion = 0

  private loader = new SnapshotLoader()
  private watchRefreshController?: AbortController
  private stopWatch?: () => void
  private watchKey = ''
  private resourceController?: AbortController
  private resourceKey = ''
  private attemptedResources = new Set<string>()
  private attemptedMigrations = new Set<string>()
  private exporting = false

  // 单源布局与拖拽状态（单一权威源，避免跨视图/Hook 重复缓冲）
  private heights: Heights = {}
  private measuredSignature = ''
  private dragDraft?: LayoutDragDraft
  private dragOrigin?: ViewLayout
  private dragCommitted = false
  private nodeDragging = false
  private offlineLayout?: MapLayout
  private cachedLayout?: MapLayout
  private cachedLayoutSnapshot?: MapSnapshot
  private cachedLayoutHeights?: Heights
  private cachedSig = ''
  private cachedSigMap?: MapSnapshot['map']
  private cachedSigLayout?: MapSnapshot['layout']

  // 导航、搜索、引用与提示状态
  private phase: 'idle' | 'out' | 'in' = 'idle'
  private exitMotion?: { ratio: number; x: number; y: number }
  private searchOpen = false
  private inspectorWidth = 320
  private reference?: ReferenceSnapshot
  private referenceError?: string
  private pendingAutoOpen?: ReadingControllerSnapshot['pendingAutoOpen']
  private nodeMenu?: { id: string; x: number; y: number }
  private notice = ''
  private noticeFading = false
  private noticeRevision = 0
  private noticeFadeTimer?: ReturnType<typeof setTimeout>
  private noticeCloseTimer?: ReturnType<typeof setTimeout>

  private focusTarget: HTMLElement | null = null
  private navigation = new NavigationTransition()
  private openTimer?: ReturnType<typeof setTimeout>
  private preOpenCamera?: { viewId: string; nodeId: string; camera?: Camera; at: number }
  private processedReference = ''
  private skipInitialReference: boolean
  private appliedNavRevision?: number
  private navigationIntent?: {
    key: string
    nodeId?: string
    historyDirection?: HistoryDirection
  }

  private viewState: ReadingControllerSnapshot

  constructor(options: ReadingControllerOptions) {
    this.sessionId = options.sessionId
    this.offline = !!options.offline
    this.host = options.host
    this.actions = options.actions
    this.callbacks = options.callbacks
    this.store = options.initialStore ?? { maps: {}, pending: {}, selectedMapId: options.initialMapId }
    this.mapId = options.initialMapId ?? this.store.selectedMapId
    this.visible = options.initialTab?.visible ?? true
    this.navRevision = options.initialTab?.navigation.revision ?? 0
    this.hasExternalListing = options.initialListing !== undefined
    this.listing = options.initialListing ?? { maps: [], diagnostics: [] }
    this.skipInitialReference = !!options.initialRestoreReading

    if (!this.offline) activeControllers.add(this)
    this.viewState = this.buildSnapshot()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): ReadingControllerSnapshot => this.viewState

  get isDisposed(): boolean {
    return this.disposed
  }

  /** React StrictMode 重新挂载复用同一实例时重新激活生命周期。 */
  revive(): void {
    if (!this.disposed) return
    this.disposed = false
    this.lifetime = new AbortController()
    this.navigation = new NavigationTransition()
    if (!this.offline) activeControllers.add(this)
    this.syncWatch()
    syncBeforeUnload()
  }

  hasUnsavedChanges(): boolean {
    if (this.offline || this.disposed) return false
    return Boolean(this.dragDraft || this.editor?.dirty || this.editor?.uncertain)
  }

  /** 渲染期静默同步来自宿主/React 的最新依赖引用，不触发 emit。 */
  syncExternal(params: {
    store: ReadingStore
    actions: ReadingStoreActions
    callbacks: ReadingControllerCallbacks
    visible: boolean
    externalListing?: MapListing
  }): void {
    this.store = params.store
    this.actions = params.actions
    this.callbacks = params.callbacks
    this.visible = params.visible
    if (params.externalListing !== undefined) {
      this.hasExternalListing = true
      this.listing = params.externalListing
    }
    this.latestReading = this.deriveReadingFromStore()
  }

  /** 同步父层目录列表更新并刷新快照视图。 */
  setExternalListing(listing: MapListing | undefined): void {
    if (listing === undefined) return
    this.hasExternalListing = true
    if (this.listing === listing) return
    this.listing = listing
    this.emit()
  }

  /** 初始化独立 ReadingPane 时的首次目录拉取（由 AtlasPane 传入 listing 时跳过，消除双份抓取）。 */
  ensureInitialListing(): void {
    if (this.hasExternalListing || this.disposed) return
    if (this.offline && this.mapId) return
    const signal = this.lifetime.signal
    void this.host
      .list(signal)
      .then(list => {
        if (signal.aborted || this.disposed) return
        this.listing = list
        if (!this.mapId && list.maps[0]) {
          this.actions.selectMap(list.maps[0].id)
        } else if (!list.maps.length) {
          this.loading = false
        }
        this.emit()
      })
      .catch(e => {
        if (!signal.aborted && !this.disposed) {
          this.error = String(e)
          this.loading = false
          this.emit()
        }
      })
  }

  /** 切换当前阅读地图 ID，重置图内瞬态并触发加载。 */
  setMapId(nextMapId: string | undefined): void {
    if (this.disposed) return
    this.mapId = nextMapId
    this.loader.cancel()
    this.loader.snapshot = undefined
    this.watchRefreshController?.abort()
    this.watchRefreshController = undefined
    this.teardownWatch()
    this.abortResourceFetch()
    this.attemptedResources.clear()
    this.dragDraft = undefined
    this.dragOrigin = undefined
    this.dragCommitted = false
    this.nodeDragging = false
    this.offlineLayout = undefined
    this.heights = {}
    this.measuredSignature = ''
    this.snapshot = undefined
    this.error = ''
    this.watchError = ''
    this.saveError = ''
    this.recoveryState = undefined
    this.leaveAction = undefined
    this.leaving = false
    if (!nextMapId && this.editor) {
      this.unsubscribeEditor?.()
      this.unsubscribeEditor = undefined
      this.editor.detach()
      this.editor = undefined
    }
    this.resetNavigation(false)
    this.latestReading = undefined
    syncBeforeUnload()
    this.emit()
    if (nextMapId) void this.load()
  }

  handleTabNavigation(nav: { revision: number; params?: unknown }): void {
    if (this.disposed || this.appliedNavRevision === nav.revision) return
    this.navRevision = nav.revision
    const params = nav.params as AtlasNavigation | undefined
    const isInitial = this.appliedNavRevision === undefined
    this.appliedNavRevision = nav.revision
    const mapId = params?.reference?.mapId ?? params?.mapId
    if (isInitial && (this.skipInitialReference || !mapId || (this.mapId && mapId !== this.mapId))) return
    if (params?.autoOpen) {
      if (!mapId || !params.workspaceKey || !this.matchesNavigation(params)) return
      if (isInitial && mapId === this.mapId) return // 首次挂载由 setMapId 加载
      const target = { mapId, workspaceKey: params.workspaceKey }
      const activeEl = this.getActiveElement()
      const editingInput = Boolean(
        activeEl?.closest?.('.inspector input, .inspector textarea, .inspector [contenteditable="true"], .note-live-editor'),
      )
      const protectedState =
        this.nodeDragging ||
        !!this.dragDraft ||
        !!this.editor?.dirty ||
        !!this.editor?.uncertain ||
        !!this.leaveAction ||
        this.reference !== undefined ||
        editingInput
      if (protectedState) {
        this.pendingAutoOpen = target
        this.emit()
        return
      }
      this.openUpdate(target)
      return
    }
    if (params && mapId) {
      void this.guard(() => {
        const matches = this.matchesNavigation(params)
        if (!matches && !params.reference) return
        this.pendingAutoOpen = undefined
        this.reference = params.reference
        this.referenceError = matches ? undefined : referenceWorkspaceError
        this.processedReference = ''
        this.emit()
        if (!matches) return
        if (mapId !== this.mapId) {
          if (this.callbacks.onMap) this.callbacks.onMap(mapId)
          else this.actions.selectMap(mapId)
        } else if (params.reference) {
          if (!isInitial) void this.load()
          else this.processPendingReference()
        }
      })
      return
    }
    void this.guard(() => {
      this.pendingAutoOpen = undefined
      this.reference = undefined
      this.emit()
      this.callbacks.onLibrary(this.snapshot?.workspaceKey)
    })
  }

  private matchesNavigation(params: AtlasNavigation): boolean {
    const sidebar = this.snapshot?.workspaceKey ?? this.listing.library?.workspaceKey
    return matchesNavigationWorkspace(params, sidebar, this.callbacks.getSessionWorkspaceKey?.()) &&
      (!this.listing.library || sameWorkspaceKey(sidebar, this.listing.library.workspaceKey))
  }

  getReading(): ReadingState | undefined {
    return this.latestReading ?? this.deriveReadingFromStore()
  }

  getReadingKey(): string {
    return this.snapshot ? readingKey(this.snapshot.workspaceKey, this.snapshot.map.id) : ''
  }

  getPendingInsertion(): PendingInsertion | undefined {
    const key = this.getReadingKey()
    return key ? this.store.pending[key] : undefined
  }

  getCurrentView() {
    const snapshot = this.snapshot
    if (!snapshot) return undefined
    const reading = this.getReading()
    return (
      snapshot.map.views.find(v => v.id === reading?.viewId) ??
      snapshot.map.views.find(v => v.id === snapshot.map.rootViewId)
    )
  }

  getCurrentViewLayout(): ViewLayout | undefined {
    const view = this.getCurrentView()
    if (!view) return undefined
    return this.computeLayout()?.views.find(v => v.viewId === view.id)
  }

  // ==================== 提示通知 ====================

  notify = (text: string): void => {
    if (this.disposed) return
    clearTimeout(this.noticeFadeTimer)
    clearTimeout(this.noticeCloseTimer)
    this.notice = text
    this.noticeFading = false
    this.noticeRevision++
    this.emit()
    if (!text) return
    this.noticeFadeTimer = setTimeout(() => {
      if (this.disposed) return
      this.noticeFading = true
      this.emit()
    }, 3000)
    this.noticeCloseTimer = setTimeout(() => {
      if (this.disposed) return
      this.notice = ''
      this.noticeFading = false
      this.emit()
    }, 3240)
  }

  dismissNotice = (): void => {
    clearTimeout(this.noticeFadeTimer)
    clearTimeout(this.noticeCloseTimer)
    this.notice = ''
    this.noticeFading = false
    this.emit()
  }

  // ==================== 文档加载、外部刷新与自愈 ====================

  load = async (manualRefresh = false): Promise<void> => {
    const currentId = this.mapId
    if (!currentId || this.lifetime.signal.aborted || this.disposed) return
    this.watchRefreshController?.abort()
    this.loading = true
    this.emit()
    const result = await this.loader.load(signal =>
      this.host.read(
        currentId,
        signal,
        this.expectedWorkspaceKey,
      ),
    )
    if (!result || this.mapId !== currentId || this.lifetime.signal.aborted || this.disposed) return
    if (manualRefresh) {
      if (result.errorCode === 'workspace_changed' || this.workspaceChanged() ||
          (result.snapshot && this.expectedWorkspaceKey && !sameWorkspaceKey(result.snapshot.workspaceKey, this.expectedWorkspaceKey))) {
        this.loading = false
        this.switchWorkspace()
        return
      }
      void this.refreshListing()
    }
    if (result.errorCode === 'recovery_required' && !this.offline && this.host.recoverMap) {
      const auto = await this.attemptAutoRecover(currentId, this.lifetime.signal)
      if (this.mapId !== currentId || this.lifetime.signal.aborted || this.disposed) return
      if (auto.recovered) {
        this.error = ''
        this.loading = false
        this.emit()
        return
      }
      this.error = auto.error ?? result.error ?? ''
      this.loading = false
      this.emit()
      return
    }
    if (result.error && this.reference && !this.referenceError) this.referenceError = result.error
    if (result.snapshot && !result.stale) {
      if (!this.applyLoadedSnapshot(result.snapshot, currentId)) return
    }
    this.error = result.error ?? ''
    this.loading = false
    this.emit()
  }

  refresh = (): void => {
    if (this.workspaceChanged()) this.switchWorkspace()
    else void this.load(true)
  }

  private workspaceChanged(): boolean {
    const current = this.expectedWorkspaceKey
    const live = this.callbacks.getSessionWorkspaceKey?.()
    return !!current && !!live && !sameWorkspaceKey(current, live)
  }

  private switchWorkspace(): void {
    void this.guard(() => {
      this.pendingAutoOpen = undefined
      this.reference = undefined
      this.referenceError = undefined
      this.listing = { maps: [], diagnostics: [] }
      // 复用切图清理，先取消在途读取、解除监听并分离编辑会话，再加载新图库。
      this.setMapId(undefined)
      if (this.callbacks.onSwitchWorkspace) this.callbacks.onSwitchWorkspace()
      else this.callbacks.onLibrary()
    })
  }

  refreshAndSelectFirst = (): void => {
    if (this.mapId) return this.refresh()
    this.error = ''
    this.loading = true
    this.emit()
    const signal = this.lifetime.signal
    const listPromise = this.callbacks.onRefreshListing
      ? this.callbacks.onRefreshListing().then(value => value ?? this.listing)
      : this.host.list(signal)
    void listPromise
      .then(value => {
        if (signal.aborted || this.disposed) return
        if (value) this.listing = value
        this.loading = false
        this.emit()
        if (!this.mapId && value?.maps[0]) this.actions.selectMap(value.maps[0].id)
      })
      .catch(e => {
        if (signal.aborted || this.disposed) return
        this.error = String(e)
        this.loading = false
        this.emit()
      })
  }

  forceUnlock = async (): Promise<void> => {
    const currentId = this.mapId
    const recoverMap = this.host.recoverMap
    if (!currentId || this.offline || !recoverMap || this.lifetime.signal.aborted || this.disposed) return
    const wsKey = this.recoveryState?.workspaceKey ?? (await this.resolveWorkspaceKey(this.lifetime.signal))
    if (!wsKey) {
      this.error = '无法确认工作区身份，请先刷新后再试。'
      this.emit()
      return
    }
    try {
      const res = await recoverMap(currentId, wsKey, this.lifetime.signal, 'force_unlock')
      if (this.lifetime.signal.aborted || this.disposed || this.mapId !== currentId) return
      this.recoveryState = undefined
      this.error = ''
      this.saveError = ''
      if (res.snapshot) {
        this.loader.snapshot = res.snapshot
        if (this.editor && this.editor.baseline.map.id === currentId) {
          this.editor.applyRecoveredSnapshot(res.snapshot)
        }
        this.applyLoadedSnapshot(res.snapshot, currentId)
        this.notify(res.message)
      } else if (res.purgePending) {
        this.error = res.message
        this.emit()
      } else {
        this.notify(res.message)
        await this.load()
      }
    } catch (e) {
      if (!this.lifetime.signal.aborted && !this.disposed) {
        this.error = e instanceof Error ? e.message : String(e)
        this.emit()
      }
    }
  }

  discardChanges = async (): Promise<boolean> => {
    const active = this.editor
    if (!active) {
      this.clearDragDraft()
      return true
    }
    try {
      const done = await active.discardLatest()
      if (done) {
        this.clearDragDraft()
        this.saveError = ''
        this.recoveryState = undefined
        syncBeforeUnload()
        this.emit()
        return true
      }
      if (active.status === 'recovery_required' && !this.offline && this.host.recoverMap) {
        const auto = await this.attemptAutoRecover(active.baseline.map.id, this.lifetime.signal)
        if (auto.recovered) {
          this.clearDragDraft()
          this.saveError = ''
          syncBeforeUnload()
          this.emit()
          return true
        }
        if (auto.error) {
          this.saveError = auto.error
          this.emit()
        }
      }
      return false
    } catch (e) {
      this.saveError = String(e)
      this.emit()
      return false
    }
  }

  /**
   * 离开守卫：切图、回目录、页签关闭或外部导航前，同时刷落未提交的拖拽布局草稿与 EditSession 正文/结构编辑。
   */
  guard = async (action: () => void): Promise<boolean> => {
    this.commitDragDraftIntoEditor()
    const active = this.editor
    if (!active) {
      action()
      return true
    }
    const allowed = await active.flush()
    syncBeforeUnload()
    if (this.lifetime.signal.aborted || this.disposed || this.editor !== active) return false
    if (allowed) {
      this.leaveAction = undefined
      this.emit()
      action()
      return true
    }
    this.saveError = active.message || '修改尚未保存，请重试或明确放弃后离开'
    this.leaveAction = action
    this.emit()
    return false
  }

  retryLeave = async (): Promise<void> => {
    if (this.leaving) return
    this.leaving = true
    this.emit()
    try {
      this.commitDragDraftIntoEditor()
      const allowed = this.editor ? await this.editor.flush() : true
      syncBeforeUnload()
      if (allowed && !this.disposed) {
        const pendingAction = this.leaveAction
        this.leaveAction = undefined
        this.leaving = false
        this.emit()
        pendingAction?.()
        return
      }
    } finally {
      if (!this.disposed && this.leaving) {
        this.leaving = false
        this.emit()
      }
    }
  }

  discardAndLeave = async (): Promise<void> => {
    if (this.leaving) return
    this.leaving = true
    this.emit()
    try {
      if (await this.discardChanges()) {
        const pendingAction = this.leaveAction
        this.leaveAction = undefined
        this.leaving = false
        this.emit()
        pendingAction?.()
        return
      }
    } finally {
      if (!this.disposed && this.leaving) {
        this.leaving = false
        this.emit()
      }
    }
  }

  cancelLeave = (): void => {
    if (this.leaving) return
    this.leaveAction = undefined
    this.emit()
    this.callbacks.focusRoot?.()
  }

  cleanupAssets = async (): Promise<void> => {
    const cleanupOrphanAssets = this.host.cleanupOrphanAssets
    if (!cleanupOrphanAssets) return
    const baseline = this.editor?.baseline ?? this.snapshot
    if (!baseline) return
    const res = await cleanupOrphanAssets(
      baseline.map.id,
      baseline.fingerprint,
      baseline.workspaceKey,
      this.lifetime.signal,
    )
    this.notify(res.deletedAssetIds.length ? `已清理 ${res.deletedAssetIds.length} 项未引用图片` : '没有可清理的未引用图片')
    void this.load()
  }

  exportOfflineMap = async (viewId: string): Promise<void> => {
    if (this.exporting) return
    this.commitDragDraftIntoEditor()
    const activeEditor = this.editor
    if (!this.offline && activeEditor && (activeEditor.dirty || activeEditor.uncertain || activeEditor.status === 'failed')) {
      const flushed = await activeEditor.flush()
      syncBeforeUnload()
      if (this.lifetime.signal.aborted || this.disposed) return
      if (!flushed) {
        this.notify(activeEditor.message || '修改尚未保存，无法导出最新版本，请先处理保存异常后再导出。')
        return
      }
    }
    const saved = this.editor?.baseline ?? this.snapshot
    if (!saved || saved.writable === false) {
      this.notify('资源不完整，不能导出完整地图')
      return
    }
    const missingNodeIds = saved.map.nodes
      .filter(node =>
        collectLocalImageHrefs(saved.notes[node.id] ?? '').some(
          href => saved.resources[`${node.id}:${href}`] === undefined,
        ),
      )
      .map(node => node.id)
    const hydrated: Record<string, string> = { ...saved.resources }
    const readResources = this.host.readResources
    if (missingNodeIds.length > 0 && readResources) {
      this.exporting = true
      try {
        const chunkSize = 4
        for (let i = 0; i < missingNodeIds.length; i += chunkSize) {
          const batch = missingNodeIds.slice(i, i + chunkSize)
          try {
            const res = await readResources(saved.map.id, batch, this.lifetime.signal, saved.workspaceKey)
            Object.assign(hydrated, res.resources)
            if (res.diagnostics.length) {
              this.notify('部分图片未能载入，不能导出完整离线包')
              return
            }
          } catch (e) {
            if (batch.length <= 1) throw e
            for (const singleId of batch) {
              const single = await readResources(
                saved.map.id,
                [singleId],
                this.lifetime.signal,
                saved.workspaceKey,
              )
              Object.assign(hydrated, single.resources)
              if (single.diagnostics.length) {
                this.notify('部分图片未能载入，不能导出完整离线包')
                return
              }
            }
          }
        }
        if (
          this.editor &&
          this.editor.baseline.map.id === saved.map.id &&
          this.editor.baseline.fingerprint === saved.fingerprint
        ) {
          this.editor.mergeResources(hydrated)
        }
      } catch (e) {
        if (!this.lifetime.signal.aborted && !this.disposed) {
          this.notify(`导出前加载图片失败：${e instanceof Error ? e.message : String(e)}`)
        }
        return
      } finally {
        this.exporting = false
      }
    }
    const fullSnapshot: MapSnapshot = { ...saved, resources: hydrated }
    const heights = fullSnapshot.fingerprint === this.snapshot?.fingerprint ? this.heights : {}
    downloadHtml(fullSnapshot, fillLayout(fullSnapshot.map, fullSnapshot.layout, heights), viewId)
    this.notify('已导出已保存版本的离线 HTML。')
  }

  // ==================== 单源布局与拖拽管理 ====================

  setMeasuredHeights(next: Heights, signature: string): void {
    const heightsChanged = JSON.stringify(this.heights) !== JSON.stringify(next)
    const sigChanged = this.measuredSignature !== signature
    if (!heightsChanged && !sigChanged) return
    if (heightsChanged) this.heights = next
    this.measuredSignature = signature
    this.emit()
  }

  startDrag = (): void => {
    const viewLayout = this.getCurrentViewLayout()
    this.dragCommitted = false
    this.nodeDragging = true
    if (!this.offline) {
      this.editor?.finishInput()
      this.dragOrigin = viewLayout ? structuredClone(viewLayout) : undefined
      this.nodeMenu = undefined
      this.searchOpen = false
    }
    this.emit()
  }

  moveNode = (id: string, x: number, y: number): void => {
    const snapshot = this.snapshot
    const reading = this.getReading()
    const currentLayout = this.computeLayout()
    if (!snapshot || !reading || !currentLayout) return
    const currentView = currentLayout.views.find(v => v.viewId === reading.viewId)
    const existingNode = currentView?.nodes.find(n => n.nodeId === id)
    if (!existingNode || (existingNode.x === x && existingNode.y === y)) return
    const previous = this.dragDraft
    const nextLayout: MapLayout = {
      ...currentLayout,
      views: currentLayout.views.map(v =>
        v.viewId !== reading.viewId
          ? v
          : {
              ...v,
              nodes: v.nodes.map(n => (n.nodeId === id ? { ...n, x, y, manual: true } : n)),
            },
      ),
    }
    this.dragDraft = {
      base: previous?.base ?? snapshot,
      viewId: reading.viewId,
      revision: (previous?.revision ?? 0) + 1,
      layout: nextLayout,
    }
    syncBeforeUnload()
    this.emit()
  }

  commitDrag = (): void => {
    this.dragCommitted = true
    if (this.offline) {
      if (this.dragDraft) {
        this.offlineLayout = this.dragDraft.layout
        this.dragDraft = undefined
      }
      this.emit()
      return
    }
    void this.saveLayoutNow()
  }

  endDrag = (): void => {
    this.nodeDragging = false
    if (!this.dragCommitted) {
      this.dragDraft = undefined
      this.dragOrigin = undefined
    }
    syncBeforeUnload()
    this.emit()
    this.callbacks.focusRoot?.()
  }

  saveLayoutNow = async (): Promise<void> => {
    const active = this.editor
    if (!active) return
    this.commitDragDraftIntoEditor()
    await active.save(true)
    syncBeforeUnload()
  }

  private prepareLayoutEdit() {
    const active = this.editor
    if (
      this.offline || this.disposed || !active || !this.snapshot || this.snapshot.writable === false ||
      this.isNavigationBusy() || this.nodeDragging || this.dragDraft ||
      ['readonly', 'conflict', 'recovery_required', 'failed'].includes(active.status)
    ) return
    if (!active.finishInput()) {
      this.notify(active.message || '节点标题不能为空，请补填标题后再继续。')
      return
    }
    const reading = this.getReading()
    if (!reading) return
    const current = this.computeLayout()
    const old = current?.views.find(v => v.viewId === reading.viewId)
    const view = active.working.map.views.find(v => v.id === reading.viewId)
    if (!old || !view) return
    return { active, view, current: old }
  }

  organizeLayout = (): void => {
    const edit = this.prepareLayoutEdit()
    if (!edit) return
    const { active, view, current } = edit
    if (current.nodes.length > 0 && current.nodes.every(n => n.manual) && current.groups.length === view.groups.length) {
      this.notify('当前视图节点已全部固定，取消固定后可整理')
      return
    }
    try {
      const nextLayout = organizeViewLayout(active.working.map, current, view.id, this.heights)
      active.setLayout(nextLayout, current)
      this.notify('已整理画布')
    } catch (error) {
      this.notify(String(error))
    }
  }

  togglePinNode = (nodeId: string): void => {
    const edit = this.prepareLayoutEdit()
    if (!edit) return
    const { active, current } = edit
    const target = current.nodes.find(n => n.nodeId === nodeId)
    if (!target) return
    const nextLayout = {
      ...current,
      nodes: current.nodes.map(n => n === target ? { ...n, manual: !n.manual } : n),
    }
    active.setLayout(nextLayout, current)
    this.notify(target.manual ? '已取消固定' : '已固定节点位置')
  }

  unpinAllInView = (): void => {
    const edit = this.prepareLayoutEdit()
    if (!edit) return
    const { active, current } = edit
    if (!current.nodes.some(n => n.manual)) return
    const nextLayout = {
      ...current,
      nodes: current.nodes.map(n => n.manual ? { ...n, manual: false } : n),
    }
    active.setLayout(nextLayout, current)
    this.notify('已取消当前视图全部节点固定')
  }

  relayoutPartial = (options: PartialRelayoutOptions): void => {
    const snapshot = this.snapshot
    const reading = this.getReading()
    const current = this.computeLayout()
    const contentSignature = this.computeContentSignature(snapshot)
    if (!snapshot || !reading || !current || this.measuredSignature !== contentSignature || this.isNavigationBusy()) {
      return
    }
    const old = current.views.find(view => view.viewId === reading.viewId)
    if (!old) return
    const active = this.editor
    if (!this.offline && !active?.finishInput()) return
    try {
      const next = relayoutViewPartial(active?.working.map ?? snapshot.map, old, this.heights, options)
      if (this.offline) {
        this.offlineLayout = {
          ...current,
          views: current.views.map(view => (view.viewId === next.viewId ? next : view)),
        }
        this.dragDraft = undefined
        this.emit()
      } else {
        this.clearDragDraft()
        active?.setLayout(next, old)
      }
    } catch (error) {
      this.notify(String(error))
    }
  }

  // ==================== 阅读导航、详情面板与引用 ====================

  runInMapAction = (action: () => void): void => {
    const active = this.editor
    if (active && !active.finishInput()) {
      this.notify(active.message || '节点标题不能为空，请补填标题后再继续。')
      return
    }
    if (active && active.dirty && active.status === 'dirty') {
      void active.save()
    }
    action()
  }

  travelHistory = (redo: boolean): boolean => {
    if (this.offline || this.leaveAction) return false
    const entry = this.editor?.travel(redo)
    if (!entry) return false
    this.navigate(entry.viewId, entry.after.kind === 'details' ? entry.after.nodeId : undefined)
    return true
  }

  setCamera = (viewId: string, camera: Camera): void => {
    const current = this.getReading()
    if (!current || current.viewId !== viewId) return
    const key = this.getReadingKey()
    if (!key) return
    this.latestReading = { ...current, cameras: { ...current.cameras, [viewId]: camera } }
    this.actions.setCamera(key, current, viewId, camera)
  }

  setDetailScroll = (nodeId: string, viewId: string | undefined, top: number): void => {
    const current = this.getReading()
    if (current?.viewId === viewId && current?.selectedNodeId === nodeId && current.detailScroll !== top) {
      const next = { ...current, detailScroll: top }
      this.commitReading(next)
    }
  }

  setInspectorWidth = (width: number): void => {
    if (this.inspectorWidth === width) return
    this.inspectorWidth = width
    this.emit()
  }

  navigate = (viewId: string, nodeId?: string, historyDirection?: HistoryDirection): void => {
    this.cancelPendingOpen()
    const snapshot = this.snapshot
    const reading = this.getReading()
    if (
      this.isNavigationBusy() ||
      !this.visible ||
      !snapshot ||
      !reading ||
      this.mapId !== snapshot.map.id ||
      !snapshot.map.views.some(v => v.id === viewId)
    ) {
      return
    }
    this.searchOpen = false
    this.nodeMenu = undefined
    this.navigationIntent = {
      key: readingKey(snapshot.workspaceKey, snapshot.map.id),
      nodeId,
      historyDirection,
    }
    const viewport = this.getViewportRect()
    const commit = (id: string) => {
      const activeSnapshot = this.snapshot
      const activeReading = this.getReading()
      const intent = this.navigationIntent
      if (
        !this.visible ||
        !activeSnapshot ||
        !activeReading ||
        !intent ||
        this.mapId !== activeSnapshot.map.id ||
        readingKey(activeSnapshot.workspaceKey, activeSnapshot.map.id) !== intent.key ||
        !activeSnapshot.map.views.some(view => view.id === id)
      ) {
        return
      }
      const next = intent.historyDirection
        ? historyReading(activeReading, activeSnapshot.map, intent.historyDirection)
        : recordReadingNavigation(
            activeReading,
            targetReading(activeReading, id, intent.nodeId, this.computeLayout(), this.heights, viewport),
          )
      if (!next) return
      if (!intent.historyDirection && next.viewId !== activeReading.viewId) {
        this.callbacks.onViewNavigation?.()
      }
      if (intent.historyDirection) {
        this.reference = undefined
      }
      this.commitReading(next, intent.key)
      this.emit()
    }
    if (reading.viewId === viewId && this.phase === 'idle') {
      commit(viewId)
      return
    }
    const layout = this.computeLayout()
    const sourceLayout = layout?.views.find(v => v.viewId === reading.viewId)
    const first = sourceLayout?.nodes[0]
    const camera = reading.cameras[reading.viewId] ?? {
      x: 24 - (first?.x ?? 0),
      y: 60 - (first?.y ?? 0),
      zoom: 1,
    }
    const source = sourceLayout?.nodes.find(
      n => n.nodeId === snapshot.map.views.find(v => v.id === viewId)?.centerNodeId,
    )
    this.exitMotion = {
      ratio: viewPath(snapshot.map, reading.viewId).includes(viewId) ? 0.99 : 1.026,
      x: source ? camera.x + (source.x + source.width / 2) * camera.zoom : viewport.width / 2,
      y: source
        ? camera.y + (source.y + nodeHeight(this.heights, reading.viewId, source.nodeId) / 2) * camera.zoom
        : viewport.height / 2,
    }
    this.navigation.navigate(
      viewId,
      this.prefersReducedMotion(),
      nextPhase => {
        this.phase = nextPhase
        this.emit()
      },
      commit,
    )
  }

  traverseHistory = (direction: HistoryDirection): void => {
    const snapshot = this.snapshot
    const reading = this.getReading()
    if (!this.visible || !snapshot || !reading || this.isNavigationBusy()) return
    const target = historyReading(reading, snapshot.map, direction)
    if (target) {
      this.runInMapAction(() => this.navigate(target.viewId, target.selectedNodeId, direction))
    } else if (!this.offline) {
      this.reference = undefined
      this.emit()
      void this.guard(() => {
        if (this.callbacks.onPageHistory) this.callbacks.onPageHistory(direction, snapshot.workspaceKey)
        else if (direction === 'back') this.callbacks.onLibrary(snapshot.workspaceKey)
      })
    }
  }

  selectNode = (id: string): void => {
    this.cancelPendingOpen()
    const reading = this.getReading()
    if (!reading || this.isNavigationBusy()) return
    this.captureActiveFocus()
    this.commitReading({
      ...reading,
      selectedNodeId: id,
      detailHidden: true,
      focusSource: id,
    })
  }

  openNote = (id: string): void => {
    this.cancelPendingOpen()
    const reading = this.getReading()
    if (!reading || this.isNavigationBusy()) return
    this.captureActiveFocus()
    this.commitReading({
      ...reading,
      selectedNodeId: id,
      detailHidden: false,
      detailScroll: id === reading.selectedNodeId ? reading.detailScroll : 0,
      focusSource: id,
    })
  }

  closeNote = (): void => {
    this.cancelPendingOpen()
    this.preOpenCamera = undefined
    const reading = this.getReading()
    if (this.isNavigationBusy()) return
    if (reading?.selectedNodeId) {
      this.commitReading({ ...reading, detailHidden: true })
      const target =
        (this.focusTarget?.isConnected ? this.focusTarget : undefined) ??
        (reading.focusSource ? this.callbacks.queryNodeElement?.(reading.focusSource) ?? null : null)
      this.callbacks.restoreFocusElement?.(target)
    }
  }

  clearSelection = (): void => {
    this.cancelPendingOpen()
    this.preOpenCamera = undefined
    const reading = this.getReading()
    if (!reading?.selectedNodeId || this.isNavigationBusy()) return
    this.commitReading({ ...reading, selectedNodeId: undefined, detailHidden: undefined })
  }

  focusNodeInView = (targetNodeId: string): void => {
    this.cancelPendingOpen()
    const reading = this.getReading()
    const snapshot = this.snapshot
    if (!this.visible || !reading || !snapshot || this.isNavigationBusy()) return
    const view = snapshot.map.views.find(v => v.id === reading.viewId)
    if (!view || !(view.centerNodeId === targetNodeId || view.occurrences.some(o => o.nodeId === targetNodeId))) return
    const viewport = this.getViewportRect()
    const next = focusNodeReading(
      reading,
      reading.viewId,
      targetNodeId,
      this.computeLayout(),
      this.heights,
      viewport,
      this.inspectorWidth + 16,
      snapshot.map,
    )
    this.reference = undefined
    this.commitReading(next)
    this.emit()
  }

  openNodeDetail = (id: string): void => {
    const reading = this.getReading()
    if (!reading || this.isNavigationBusy()) return
    this.captureActiveFocus()
    if (reading.selectedNodeId === id && !reading.detailHidden) return
    const panelWasClosed = !reading.selectedNodeId || !!reading.detailHidden
    this.preOpenCamera = {
      viewId: reading.viewId,
      nodeId: id,
      camera: reading.cameras[reading.viewId] ? { ...reading.cameras[reading.viewId] } : undefined,
      at: Date.now(),
    }
    this.cancelPendingOpen()
    if (this.prefersReducedMotion()) {
      this.focusNodeInView(id)
      return
    }
    this.commitReading({
      ...reading,
      selectedNodeId: id,
      detailHidden: panelWasClosed ? true : false,
      focusSource: id,
    })
    const expectedViewId = reading.viewId
    this.openTimer = setTimeout(() => {
      this.openTimer = undefined
      if (this.disposed) return
      const activeReading = this.getReading()
      if (!this.visible || !activeReading || activeReading.viewId !== expectedViewId || this.isNavigationBusy()) return
      if (activeReading.selectedNodeId !== id) return
      this.focusNodeInView(id)
    }, 100)
  }

  drillFromNode = (nodeId: string, destViewId: string): void => {
    this.cancelPendingOpen()
    const reading = this.getReading()
    if (!reading || this.isNavigationBusy()) return
    const saved = this.preOpenCamera
    if (
      saved &&
      saved.viewId === reading.viewId &&
      saved.nodeId === nodeId &&
      Date.now() - saved.at < 650
    ) {
      const cameras = { ...reading.cameras }
      if (saved.camera) cameras[saved.viewId] = saved.camera
      else delete cameras[saved.viewId]
      this.commitReading({ ...reading, cameras, detailHidden: true })
    } else if (!reading.detailHidden) {
      this.commitReading({ ...reading, detailHidden: true })
    }
    this.preOpenCamera = undefined
    this.navigate(destViewId)
  }

  openNode = (id: string): void => {
    const snapshot = this.snapshot
    const view = this.getCurrentView()
    if (!snapshot || !view) return
    const targetNode = snapshot.map.nodes.find(n => n.id === id)
    if (!targetNode) return
    const dest = nodeDestination(targetNode, view.id)
    this.captureNodeFocus(id)
    this.runInMapAction(() => {
      if (dest) this.drillFromNode(id, dest)
      else this.openNodeDetail(id)
    })
  }

  enterSubgraphFromInspector = (nodeId: string, destViewId: string): void => {
    this.captureNodeFocus(nodeId)
    this.runInMapAction(() => this.drillFromNode(nodeId, destViewId))
  }

  openSearch = (): void => {
    this.runInMapAction(() => {
      this.focusTarget = (this.getActiveElement() as HTMLElement | null) ?? null
      this.searchOpen = true
      this.emit()
    })
  }

  closeSearch = (): void => {
    this.searchOpen = false
    this.emit()
    this.callbacks.restoreFocusElement?.(this.focusTarget)
  }

  chooseMap = (id: string): void => {
    this.reference = undefined
    this.emit()
    void this.guard(() => {
      if (this.callbacks.onMap) this.callbacks.onMap(id)
      else this.actions.selectMap(id)
    })
  }

  openNodeMenu = (id: string, x: number, y: number): void => {
    const bounds = this.getViewportRect()
    this.captureNodeFocus(id)
    this.nodeMenu = {
      id,
      x: Math.max(8, Math.min(x - bounds.left, bounds.width - 188)),
      y: Math.max(8, Math.min(y - bounds.top, bounds.height - 148)),
    }
    this.emit()
  }

  closeNodeMenu = (restoreFocus = true): void => {
    if (!this.nodeMenu) return
    this.nodeMenu = undefined
    this.emit()
    if (restoreFocus) this.callbacks.restoreFocusElement?.(this.focusTarget)
  }

  insert = (
    selected: SelectionSnapshot,
    nodeId = this.getReading()?.selectedNodeId,
    kind: 'node' | 'selection' | 'plot' | 'note-position' = 'selection',
    visual?: SafeThemedSvgArtifact,
    anchor?: NoteAnchor,
  ): void => {
    const snapshot = this.snapshot
    const reading = this.getReading()
    const { addReference } = this.callbacks
    if (this.offline || !addReference || !snapshot || !nodeId || !reading) return
    const saved = kind === 'plot' || kind === 'note-position' ? this.editor?.baseline ?? snapshot : snapshot
    const node = saved.map.nodes.find(n => n.id === nodeId)
    if (!node || (anchor && (anchor.mapId !== saved.map.id || anchor.nodeId !== nodeId))) return
    const content = visual?.canonicalContent
    if (kind === 'plot') {
      const actual = noteVisuals(saved.notes[nodeId] ?? '').find(token => token.artifact?.id === visual?.id)
      if (
        saved.map.id !== snapshot.map.id ||
        !sameWorkspaceKey(saved.workspaceKey, snapshot.workspaceKey) ||
        !actual?.artifact ||
        actual.artifact.canonicalContent !== content
      ) {
        this.notify('已保存的笔记中找不到此图块，请重新打开笔记后再引用。')
        return
      }
    }
    const snapshotRef: ReferenceSnapshot = {
      version: 1,
      kind,
      ...selected,
      mapId: saved.map.id,
      nodeId: node.id,
      originViewId: reading.viewId,
      fingerprint: saved.fingerprint,
      noteDigest: referenceContentDigest(saved, node),
      mapTitle: saved.map.title,
      nodeTitle: node.title,
      sessionId: this.sessionId,
      workspaceKey: saved.workspaceKey,
      ...(visual && { plotId: visual.id, plotContent: content }),
      ...(anchor && { anchor }),
      resourceAddress: safeFileAddress(this.sessionId, `dsh-knowledge-maps/${saved.map.id}/map.json`),
    }
    this.insertSnapshot({ snapshot: snapshotRef, sessionId: this.sessionId })
  }

  retryPendingInsert = (): void => {
    const snapshot = this.snapshot
    const pending = this.getPendingInsertion()
    if (
      !pending ||
      !snapshot ||
      !sameWorkspaceKey(pending.snapshot.workspaceKey, snapshot.workspaceKey) ||
      pending.snapshot.mapId !== snapshot.map.id
    ) {
      return
    }
    this.insertSnapshot(pending)
  }

  private insertSnapshot(pending: PendingInsertion): void {
    const { addReference } = this.callbacks
    if (this.offline || !addReference) return
    const outcome = insertPending(pending, {
      sessionId: this.sessionId,
      alive: !this.lifetime.signal.aborted && this.visible,
      insert: addReference,
    })
    const key = this.getReadingKey()
    if (key) this.actions.setPending(key, outcome.pending)
    this.notify(outcome.message)
  }

  acceptPendingAutoOpen = (): void => {
    const target = this.pendingAutoOpen
    if (!target) return
    if (!this.matchesNavigation(target)) {
      this.notify('会话工作目录已变更，请刷新切换至当前工作目录。')
      return
    }
    this.openUpdate(target)
  }

  private openUpdate(target: { mapId: string; workspaceKey: string }): void {
    void this.guard(() => {
      if (!this.matchesNavigation(target)) return
      this.pendingAutoOpen = undefined
      this.reference = undefined
      this.emit()
      if (target.mapId !== this.mapId) {
        if (this.callbacks.onMap) this.callbacks.onMap(target.mapId)
        else this.actions.selectMap(target.mapId)
      } else {
        void this.load()
      }
    })
  }

  dismissPendingAutoOpen = (): void => {
    this.pendingAutoOpen = undefined
    this.emit()
  }

  dismissReference = (): void => {
    this.reference = undefined
    this.emit()
  }

  // ==================== 生命周期与会话清理 ====================

  /** 宿主关闭侧栏会话时调用：将未提交拖拽刷入 EditSession 并解除 beforeunload 挂起。 */
  closeSession(): void {
    this.commitDragDraftIntoEditor()
    this.dragDraft = undefined
    this.dragOrigin = undefined
    this.nodeDragging = false
    activeControllers.delete(this)
    syncBeforeUnload()
  }

  dropDraftForMap(targetWorkspaceKey: string, mapId: string): void {
    if (
      this.dragDraft &&
      workspaceComparisonKey(this.dragDraft.base.workspaceKey) === targetWorkspaceKey &&
      this.dragDraft.base.map.id === mapId
    ) {
      this.dragDraft = undefined
      this.dragOrigin = undefined
      this.nodeDragging = false
      syncBeforeUnload()
      this.emit()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort()
    this.loader.cancel()
    this.watchRefreshController?.abort()
    this.teardownWatch()
    this.abortResourceFetch()
    this.cancelPendingOpen()
    clearTimeout(this.noticeFadeTimer)
    clearTimeout(this.noticeCloseTimer)
    this.navigation.dispose()
    this.commitDragDraftIntoEditor()
    this.dragDraft = undefined
    this.dragOrigin = undefined
    this.nodeDragging = false
    this.unsubscribeEditor?.()
    this.unsubscribeEditor = undefined
    this.editor?.detach()
    this.editor = undefined
    activeControllers.delete(this)
    syncBeforeUnload()
  }

  // ==================== 内部协调实现 ====================

  private isNavigationBusy(): boolean {
    return this.phase !== 'idle'
  }

  private deriveReadingFromStore(): ReadingState | undefined {
    const snapshot = this.snapshot
    if (!snapshot) return undefined
    const key = readingKey(snapshot.workspaceKey, snapshot.map.id)
    const stored = this.store.maps[key]
    return stored?.sessionId === this.sessionId
      ? stored
      : initialReading(snapshot.workspaceKey, this.sessionId, snapshot.map)
  }

  private commitReading(next: ReadingState, key = this.getReadingKey()): void {
    this.latestReading = next
    if (key) this.actions.setReading(key, next)
    this.ensureSelectedNodeResources()
  }

  private cancelPendingOpen(): void {
    if (this.openTimer !== undefined) {
      clearTimeout(this.openTimer)
      this.openTimer = undefined
    }
  }

  private resetNavigation(shouldEmit = true): void {
    this.cancelPendingOpen()
    this.preOpenCamera = undefined
    this.searchOpen = false
    this.nodeMenu = undefined
    this.phase = 'idle'
    this.exitMotion = undefined
    this.navigationIntent = undefined
    this.navigation.dispose()
    this.navigation = new NavigationTransition()
    if (shouldEmit) this.emit()
  }

  private clearDragDraft(): void {
    this.dragDraft = undefined
    this.dragOrigin = undefined
    this.dragCommitted = false
    this.nodeDragging = false
    syncBeforeUnload()
  }

  /** 将活跃拖拽草稿提交到 EditSession（不直接触发独立异步保存，便于 guard/save/export 统一落盘）。 */
  private commitDragDraftIntoEditor(): boolean {
    if (this.offline || !this.dragDraft || !this.editor) return false
    const draft = this.dragDraft
    const target = draft.layout.views.find(v => v.viewId === draft.viewId)
    const before =
      this.dragOrigin ??
      draft.base.layout?.views.find(v => v.viewId === draft.viewId) ??
      fillLayout(draft.base.map, draft.base.layout, this.heights).views.find(v => v.viewId === draft.viewId)
    const samePosition =
      !!target &&
      !!before &&
      target.nodes.every(n => {
        const old = before.nodes.find(b => b.nodeId === n.nodeId)
        return old?.x === n.x && old?.y === n.y
      })
    this.dragDraft = undefined
    this.dragOrigin = undefined
    this.nodeDragging = false
    if (target && !samePosition) {
      this.editor.record(
        { kind: 'layout', viewId: target.viewId, layout: { ...target, mode: target.mode ?? 'vertical' } },
        target.viewId,
        before,
        'move',
      )
      syncBeforeUnload()
      return true
    }
    syncBeforeUnload()
    this.emit()
    return false
  }

  private get expectedWorkspaceKey(): string | undefined {
    return this.snapshot?.workspaceKey ?? this.listing.library?.workspaceKey ??
      (this.referenceError ? undefined : this.reference?.workspaceKey)
  }

  private applyLoadedSnapshot(nextSnapshot: MapSnapshot, currentId: string): boolean {
    if (this.expectedWorkspaceKey && !sameWorkspaceKey(nextSnapshot.workspaceKey, this.expectedWorkspaceKey)) {
      this.error = '会话工作目录已变更，请刷新切换至当前工作目录。'
      if (this.reference) this.referenceError = this.error
      this.loading = false
      this.emit()
      return false
    }
    this.recoveryState = undefined
    if (!this.offline) {
      const active = editSession(this.sessionId, this.host as HostAdapter, nextSnapshot)
      if (this.editor !== active) {
        this.unsubscribeEditor?.()
        this.editor?.detach()
        this.editor = active
        this.unsubscribeEditor = active.subscribe(() => {
          if (this.lifetime.signal.aborted || this.disposed || this.mapId !== active.working.map.id) return
          this.snapshot = active.working
          this.isSaving = active.status === 'saving'
          const blocked = ['failed', 'conflict', 'recovery_required', 'readonly'].includes(active.status)
          this.saveError = blocked ? active.message : ''
          if (active.status === 'recovery_required' && active.manualUnlockRequired) {
            this.recoveryState = {
              canForceUnlock: true,
              message: active.message,
              affectedPaths: active.affectedPaths,
              workspaceKey: active.baseline.workspaceKey,
            }
          } else if (active.status !== 'recovery_required') {
            this.recoveryState = undefined
          }
          if (active.message && !blocked) this.notify(active.message)
          this.editorVersion++
          syncBeforeUnload()
          this.syncWatch()
          this.ensureSelectedNodeResources()
          this.emit()
        })
      }
      this.snapshot = active.working
      this.isSaving = active.status === 'saving'
      const blocked = ['failed', 'conflict', 'recovery_required', 'readonly'].includes(active.status)
      this.saveError = blocked ? active.message : ''
      if (active.message && !blocked) this.notify(active.message)
      const migrateLegacy = this.host.migrateLegacy
      if (!blocked && !active.dirty && nextSnapshot.writable !== false && migrateLegacy) {
        const migrationKey = `${nextSnapshot.workspaceKey}\0${nextSnapshot.map.id}\0${nextSnapshot.fingerprint}`
        if (!this.attemptedMigrations.has(migrationKey)) {
          const plan = planLegacyMapMigration(nextSnapshot, isValidNormalizedPlot)
          if (plan.needsMigration) {
            this.attemptedMigrations.add(migrationKey)
            const targetMapId = nextSnapshot.map.id
            const signal = this.lifetime.signal
            void migrateLegacy(nextSnapshot, signal)
              .then(res => {
                if (signal.aborted || this.disposed || this.mapId !== targetMapId || !res.migrated) return
                if (this.editor && !this.editor.dirty) {
                  const refreshed = editSession(this.sessionId, this.host as HostAdapter, res.snapshot)
                  this.snapshot = refreshed.working
                } else if (!this.editor) {
                  this.snapshot = res.snapshot
                }
                this.syncWatch()
                this.emit()
                const brief = res.changes.slice(0, 2).join('、')
                this.notify(brief ? `已自动转化旧格式：${brief}` : '已自动转化旧格式数据')
              })
              .catch(() => {
                /* 只读会话或并发冲突时静默保持内存无损兼容 */
              })
          }
        }
      }
    } else {
      this.snapshot = nextSnapshot
    }

    const currentKey = readingKey(nextSnapshot.workspaceKey, currentId)
    const state = this.getReading()
    if (state && state.mapId === currentId && sameWorkspaceKey(state.workspaceKey, nextSnapshot.workspaceKey)) {
      const reconciled = reconcileReading(state, nextSnapshot.map)
      this.latestReading = reconciled.state
      this.actions.setReading(currentKey, reconciled.state)
      if (reconciled.notice) this.notify(reconciled.notice)
    }
    syncBeforeUnload()
    this.syncWatch()
    this.ensureSelectedNodeResources()
    this.emit()
    this.processPendingReference()
    return true
  }

  private async resolveWorkspaceKey(signal: AbortSignal): Promise<string | undefined> {
    const known = this.expectedWorkspaceKey ?? this.editor?.baseline.workspaceKey
    if (known) return known
    try {
      const freshList = this.callbacks.onRefreshListing
        ? (await this.callbacks.onRefreshListing()) ?? this.listing
        : await this.host.list(signal)
      if (!signal.aborted && !this.disposed && freshList) {
        this.listing = freshList
        this.emit()
      }
      return freshList?.library?.workspaceKey
    } catch {
      return undefined
    }
  }

  private async refreshListing(): Promise<void> {
    const signal = this.lifetime.signal
    try {
      const value = this.callbacks.onRefreshListing
        ? await this.callbacks.onRefreshListing()
        : await this.host.list(signal)
      if (signal.aborted || this.disposed || !value) return
      if (this.workspaceChanged() || (this.expectedWorkspaceKey && value.library &&
          !sameWorkspaceKey(this.expectedWorkspaceKey, value.library.workspaceKey))) {
        this.switchWorkspace()
        return
      }
      this.listing = value
      this.emit()
    } catch (e) {
      if (!signal.aborted && !this.disposed) {
        if (e && typeof e === 'object' && 'code' in e && e.code === 'workspace_changed') {
          this.switchWorkspace()
          return
        }
        this.error = String(e)
        this.emit()
      }
    }
  }

  private async attemptAutoRecover(
    currentId: string,
    signal: AbortSignal,
  ): Promise<{ recovered: boolean; error?: string }> {
    const recoverMap = this.host.recoverMap
    if (this.offline || !recoverMap) return { recovered: false }
    const wsKey = await this.resolveWorkspaceKey(signal)
    if (!wsKey || signal.aborted || this.disposed || this.mapId !== currentId) return { recovered: false }
    try {
      const res = await recoverMap(currentId, wsKey, signal, 'safe')
      if (signal.aborted || this.disposed || this.mapId !== currentId) return { recovered: false }
      if (res.outcome === 'manual_unlock_required') {
        this.recoveryState = {
          canForceUnlock: res.canForceUnlock ?? true,
          message: res.message,
          affectedPaths: res.affectedPaths,
          workspaceKey: wsKey,
        }
        this.emit()
        return { recovered: false, error: res.message }
      }
      this.recoveryState = undefined
      if (res.snapshot) {
        this.loader.snapshot = res.snapshot
        this.applyLoadedSnapshot(res.snapshot, currentId)
        if (res.outcome !== 'already_clean') this.notify(res.message)
        return { recovered: true }
      }
      if (res.purgePending) {
        return { recovered: false, error: res.message }
      }
      const reread = await this.host.read(currentId, signal, wsKey)
      if (signal.aborted || this.disposed || this.mapId !== currentId) return { recovered: false }
      this.loader.snapshot = reread
      this.applyLoadedSnapshot(reread, currentId)
      if (res.outcome !== 'already_clean') this.notify(res.message)
      return { recovered: true }
    } catch (e) {
      const code = typeof e === 'object' && e !== null && 'code' in e ? String((e as { code?: unknown }).code) : ''
      if (code === 'permission_denied') {
        this.recoveryState = undefined
        this.emit()
        return {
          recovered: false,
          error: '导图存在未完结的保存锁定；当前会话为只读，无法自动恢复，请切换到允许工作区写入的会话后重新打开。',
        }
      }
      return { recovered: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  private async refreshFromWatch(): Promise<void> {
    const currentId = this.mapId
    if (!currentId || this.lifetime.signal.aborted || this.disposed || this.workspaceChanged()) return
    const knownFp = this.editor?.baseline.fingerprint || this.snapshot?.fingerprint
    const readIfChanged = this.host.readIfChanged
    if (!this.offline && readIfChanged && knownFp) {
      this.watchRefreshController?.abort()
      const controller = new AbortController()
      this.watchRefreshController = controller
      const onLifetimeAbort = () => controller.abort()
      this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true })
      try {
        const res = await readIfChanged(
          currentId,
          knownFp,
          controller.signal,
          this.expectedWorkspaceKey,
        )
        if (controller.signal.aborted || this.mapId !== currentId || this.lifetime.signal.aborted || this.disposed) {
          return
        }
        if (res.notModified) return
        this.loader.snapshot = res.snapshot
        if (!this.applyLoadedSnapshot(res.snapshot, currentId)) return
        this.error = ''
        this.emit()
        return
      } catch (e) {
        if (controller.signal.aborted || this.mapId !== currentId || this.lifetime.signal.aborted || this.disposed) {
          return
        }
        const code = typeof e === 'object' && e !== null && 'code' in e ? String((e as { code?: unknown }).code) : ''
        if (code === 'recovery_required' && this.host.recoverMap) {
          const auto = await this.attemptAutoRecover(currentId, this.lifetime.signal)
          if (this.mapId !== currentId || this.lifetime.signal.aborted || this.disposed) return
          if (auto.recovered) {
            this.error = ''
            this.emit()
            return
          }
          this.error = auto.error ?? (e instanceof Error ? e.message : String(e))
          this.emit()
          return
        }
        this.error = e instanceof Error ? e.message : String(e)
        this.emit()
        return
      } finally {
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort)
      }
    }
    await this.load()
  }

  private syncWatch(): void {
    const watch = this.host.watch
    if (this.disposed || this.offline || !watch || !this.snapshot) {
      this.teardownWatch()
      return
    }
    const deps = this.snapshot.files.map(f => f.path).join('\n')
    const nextKey = `${this.snapshot.map.id}\0${this.snapshot.workspaceKey}\0${deps}`
    if (this.watchKey === nextKey && this.stopWatch) return
    this.teardownWatch()
    this.watchKey = nextKey
    if (this.watchError) this.watchError = ''
    this.stopWatch = watch(
      this.snapshot,
      () => {
        void this.refreshFromWatch()
      },
      msg => {
        if (this.disposed) return
        this.watchError = msg
        this.emit()
      },
      this.lifetime.signal,
    )
  }

  private teardownWatch(): void {
    this.stopWatch?.()
    this.stopWatch = undefined
    this.watchKey = ''
  }

  private abortResourceFetch(): void {
    if (this.resourceController) {
      this.resourceController.abort()
      this.resourceController = undefined
      this.resourceKey = ''
    }
  }

  /** 打开节点详情时按需懒加载本节点图片资源。 */
  ensureSelectedNodeResources(): void {
    const readResources = this.host.readResources
    if (this.disposed || this.offline || !readResources || !this.snapshot) {
      this.abortResourceFetch()
      return
    }
    const selectedNodeId = this.getReading()?.selectedNodeId
    const selectedNote = selectedNodeId ? (this.snapshot.notes[selectedNodeId] ?? '') : ''
    if (!selectedNodeId || !selectedNote) {
      this.abortResourceFetch()
      return
    }
    const snapshot = this.snapshot
    const missing = collectLocalImageHrefs(selectedNote).filter(
      href => snapshot.resources[`${selectedNodeId}:${href}`] === undefined,
    )
    if (!missing.length) return
    const targetMapId = snapshot.map.id
    const targetWsKey = snapshot.workspaceKey
    const fetchKey = `${targetMapId}\0${snapshot.fingerprint}\0${selectedNodeId}\0${missing.join('\n')}`
    if (this.attemptedResources.has(fetchKey)) return
    if (this.resourceKey && this.resourceKey !== fetchKey) {
      this.abortResourceFetch()
    }
    this.attemptedResources.add(fetchKey)
    const controller = new AbortController()
    this.resourceController = controller
    this.resourceKey = fetchKey
    let completed = false
    void readResources(targetMapId, [selectedNodeId], controller.signal, targetWsKey)
      .then(res => {
        completed = true
        if (this.resourceController === controller) {
          this.resourceController = undefined
          this.resourceKey = ''
        }
        if (controller.signal.aborted || this.lifetime.signal.aborted || this.disposed || this.mapId !== targetMapId) {
          return
        }
        if (Object.keys(res.resources).length) {
          if (this.editor && this.editor.baseline.map.id === targetMapId) {
            this.editor.mergeResources(res.resources)
          } else if (this.snapshot && this.snapshot.map.id === targetMapId) {
            this.snapshot = { ...this.snapshot, resources: { ...this.snapshot.resources, ...res.resources } }
            this.emit()
          }
        }
        if (res.diagnostics.length) {
          this.notify(`部分节点图片未能载入：${res.diagnostics[0].message}`)
        }
      })
      .catch(err => {
        if (this.resourceController === controller) {
          this.resourceController = undefined
          this.resourceKey = ''
        }
        if (!completed && !controller.signal.aborted && !this.lifetime.signal.aborted && !this.disposed) {
          this.attemptedResources.delete(fetchKey)
          this.notify(`加载节点图片失败：${err instanceof Error ? err.message : String(err)}`)
        }
      })
  }

  private processPendingReference(): void {
    if (!this.reference || this.referenceError || !this.snapshot || this.snapshot.map.id !== this.reference.mapId) return
    const token = `${this.navRevision}:${JSON.stringify(this.reference)}`
    if (this.processedReference === token) return
    this.processedReference = token
    if (!this.matchesNavigation({ reference: this.reference })) {
      this.referenceError = referenceWorkspaceError
      this.emit()
      return
    }
    const target = resolveReference(this.reference, this.snapshot)
    if (!target.nodeId || !target.viewId) {
      this.referenceError = target.message
      this.emit()
      return
    }
    this.runInMapAction(() => this.navigate(target.viewId!, target.nodeId))
    if (target.message) this.notify(target.message)
  }

  private getViewportRect(): { width: number; height: number; left: number; top: number } {
    return this.callbacks.getViewportRect?.() ?? { width: 360, height: 500, left: 0, top: 0 }
  }

  private getActiveElement(): Element | null {
    if (this.callbacks.getActiveElement) return this.callbacks.getActiveElement()
    return typeof document !== 'undefined' ? document.activeElement : null
  }

  private captureActiveFocus(): void {
    const active = this.getActiveElement() as HTMLElement | null
    if (!active?.closest?.('.node-menu')) {
      this.focusTarget = active
    }
  }

  private captureNodeFocus(nodeId: string): void {
    this.focusTarget = this.callbacks.queryNodeElement?.(nodeId) ?? null
  }

  private prefersReducedMotion(): boolean {
    if (this.callbacks.prefersReducedMotion) return this.callbacks.prefersReducedMotion()
    return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  }

  private computeContentSignature(snapshot?: MapSnapshot): string {
    if (!snapshot) return ''
    if (this.cachedSigMap === snapshot.map && this.cachedSigLayout === snapshot.layout) {
      return this.cachedSig
    }
    this.cachedSigMap = snapshot.map
    this.cachedSigLayout = snapshot.layout
    this.cachedSig = JSON.stringify([
      snapshot.map.id,
      snapshot.map.views.map(v => [v.id, v.occurrences.map(o => [o.nodeId, o.groupId])]),
      snapshot.map.nodes.map(n => [n.id, n.title, n.summary, n.category, n.icon, Boolean(n.childViewId)]),
      snapshot.layout?.views.map(v => [v.viewId, v.nodes.map(n => [n.nodeId, n.width])]) ?? [],
    ])
    return this.cachedSig
  }

  private computeLayout(): MapLayout | undefined {
    if (this.dragDraft) return this.dragDraft.layout
    if (this.offline && this.offlineLayout) return this.offlineLayout
    if (!this.snapshot) return undefined
    if (
      this.cachedLayout &&
      this.cachedLayoutSnapshot === this.snapshot &&
      this.cachedLayoutHeights === this.heights
    ) {
      return this.cachedLayout
    }
    this.cachedLayoutSnapshot = this.snapshot
    this.cachedLayoutHeights = this.heights
    this.cachedLayout = fillLayout(this.snapshot.map, this.snapshot.layout, this.heights)
    return this.cachedLayout
  }

  private buildSnapshot(): ReadingControllerSnapshot {
    return {
      listing: this.listing,
      snapshot: this.snapshot,
      loading: this.loading,
      isSaving: this.isSaving,
      error: this.error,
      watchError: this.watchError,
      saveError: this.saveError,
      recoveryState: this.recoveryState,
      leaveAction: this.leaveAction,
      leaving: this.leaving,
      editor: this.editor,
      editorStatus: this.editor?.status,
      editorErrorCode: this.editor?.errorCode ?? '',
      editorDirty: !!this.editor?.dirty,
      editorUncertain: !!this.editor?.uncertain,
      editorVersion: this.editorVersion,
      heights: this.heights,
      measuredSignature: this.measuredSignature,
      contentSignature: this.computeContentSignature(this.snapshot),
      layout: this.computeLayout(),
      hasDragDraft: !!this.dragDraft,
      nodeDragging: this.nodeDragging,
      phase: this.phase,
      exitMotion: this.exitMotion,
      searchOpen: this.searchOpen,
      inspectorWidth: this.inspectorWidth,
      reference: this.reference,
      referenceError: this.reference ? this.referenceError : undefined,
      pendingAutoOpen: this.pendingAutoOpen,
      nodeMenu: this.nodeMenu,
      notice: this.notice,
      noticeFading: this.noticeFading,
      noticeRevision: this.noticeRevision,
    }
  }

  private emit(): void {
    if (this.disposed) return
    this.viewState = this.buildSnapshot()
    for (const listener of this.listeners) listener()
  }
}
