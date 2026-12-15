import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react'
import type { MapListing } from '../../shared/map-types.ts'
import { restoreFocus } from '../focus-management.ts'
import { measureNodes } from '../measure-nodes.ts'
import type { HistoryDirection } from '../navigation.ts'
import {
  ReadingController,
  type ReadingControllerCallbacks,
  type ReadingHost,
  type ReadingStoreActions,
  type ReadingTabInfo,
} from '../reading-controller.ts'
import type { ReadingStore } from '../reading-state.ts'

export interface UseReadingControllerOptions {
  sessionId: string
  offline?: boolean
  host: ReadingHost
  store: ReadingStore
  actions: ReadingStoreActions
  tab: ReadingTabInfo
  rootRef: RefObject<HTMLDivElement | null>
  externalListing?: MapListing
  restoreReading?: boolean
  onLibrary: (workspaceKey?: string) => void
  onMap?: (id: string) => void
  onPageHistory?: (direction: HistoryDirection, workspaceKey: string) => void
  onViewNavigation?: () => void
  onRefreshListing?: () => Promise<MapListing | void>
  onSwitchWorkspace?: () => void
  addReference?: ReadingControllerCallbacks['addReference']
  getSessionWorkspaceKey?: ReadingControllerCallbacks['getSessionWorkspaceKey']
}

export function useReadingController(options: UseReadingControllerOptions) {
  const {
    sessionId,
    offline,
    host,
    store,
    actions,
    tab,
    rootRef,
    externalListing,
    restoreReading,
    onLibrary,
    onMap,
    onPageHistory,
    onViewNavigation,
    onRefreshListing,
    onSwitchWorkspace,
    addReference,
    getSessionWorkspaceKey,
  } = options
  const mapId = store.selectedMapId
  const measurementsRef = useRef<HTMLDivElement>(null)

  const callbacks: ReadingControllerCallbacks = {
    onLibrary,
    onMap,
    onPageHistory,
    onViewNavigation,
    onRefreshListing,
    onSwitchWorkspace,
    addReference,
    getSessionWorkspaceKey,
    getViewportRect: () => {
      const rect = rootRef.current?.querySelector('.content-area')?.getBoundingClientRect()
      return rect
        ? { width: rect.width, height: rect.height, left: rect.left, top: rect.top }
        : { width: 360, height: 500, left: 0, top: 0 }
    },
    getActiveElement: () => (typeof document !== 'undefined' ? document.activeElement : null),
    restoreFocusElement: element => restoreFocus(element, rootRef.current),
    queryNodeElement: nodeId => rootRef.current?.querySelector<HTMLElement>(`[data-node="${nodeId}"]`) ?? null,
    focusRoot: () => rootRef.current?.focus({ preventScroll: true }),
    prefersReducedMotion: () =>
      typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  }

  const controller = useMemo(
    () =>
      new ReadingController({
        sessionId,
        offline,
        host,
        actions,
        callbacks,
        initialStore: store,
        initialMapId: mapId,
        initialTab: tab,
        initialListing: externalListing,
        initialRestoreReading: restoreReading,
      }),
    [sessionId, offline, host],
  )

  controller.syncExternal({
    store,
    actions,
    callbacks,
    visible: tab.visible,
    externalListing,
  })

  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  useEffect(() => {
    controller.revive()
    controller.ensureInitialListing()
    return () => controller.dispose()
  }, [controller])

  useEffect(() => {
    controller.setExternalListing(externalListing)
  }, [controller, externalListing])

  useEffect(() => {
    controller.handleTabNavigation(tab.navigation)
  }, [controller, tab.navigation.revision])

  useEffect(() => {
    controller.setMapId(mapId)
  }, [controller, mapId])

  useLayoutEffect(() => {
    const container = measurementsRef.current
    if (!state.snapshot || !container || !state.contentSignature) return
    const measure = () => {
      controller.setMeasuredHeights(measureNodes(container), state.contentSignature)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    let alive = true
    void document.fonts?.ready.then(() => {
      if (alive) measure()
    })
    return () => {
      alive = false
      observer.disconnect()
    }
  }, [controller, state.contentSignature])

  return { controller, state, measurementsRef }
}
