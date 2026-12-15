import { SaveStatus } from './SaveStatus.tsx'
import type { LayoutSaveStatus } from './SaveStatus.tsx'
import type { KnowledgeMap, View, MapEntry } from '../../shared/map-types.ts'
import { viewPath } from '../navigation.ts'
import { Breadcrumbs } from './Breadcrumbs.tsx'
import { ToolIcon } from './ToolIcon.tsx'
import { useAtlasThemeContext } from '../theme.ts'
export function MapHeader({ map, view, navigate, search, refresh, library, exportMap, offline, saveStatus, onOrganize, allPinned, pinnedCount, onUnpinAll }: {
  onOrganize?: () => void; allPinned?: boolean; pinnedCount?: number; onUnpinAll?: () => void
  map: KnowledgeMap; view: View; maps: MapEntry[]; selectMap: (id: string) => void
  navigate: (id: string) => void; search: () => void
  refresh: () => void; library: () => void
  exportMap?: () => void; offline?: boolean; saveStatus?: LayoutSaveStatus
}) {
  const theme = useAtlasThemeContext()
  const depth = viewPath(map, view.id).length
  const total = Math.max(...map.views.map(v => viewPath(map, v.id).length))
  return <header className="map-header">
    <div className="head-top"><div className="head-title"><h1>{view.title}</h1></div>
      <div className="head-tools">
        <button className="btn search-action" aria-label="搜索当前地图" title="搜索节点（Ctrl/⌘+K）" onClick={search}><ToolIcon name="search"/><span className="button-caption">查找节点</span></button>
        {exportMap && <button className="btn" title="导出离线 HTML" aria-label="导出离线 HTML" onClick={exportMap}><ToolIcon name="export"/><span className="button-caption">导出</span></button>}
        <span className="depth-pill">第 {depth} / {total} 层 · {view.occurrences.length} 节点</span>
      </div>
    </div>
    <div className="atlas-path-row"><Breadcrumbs map={map} viewId={view.id} navigate={navigate}/><div className="atlas-host-tools">
      {!offline && <button className="atlas-host-button" onClick={library} title="全部导图"><ToolIcon name="library"/>全部导图</button>}
      {!offline && onOrganize && <button
        type="button" className="atlas-host-button atlas-quiet-icon"
        aria-label="整理画布" disabled={Boolean(allPinned)}
        title={allPinned ? '当前视图节点已全部固定，取消固定后可整理' : '整理画布（保留已固定节点）'}
        onClick={onOrganize}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M3 3v18"/>
          <rect x="7" y="5" width="14" height="5" rx="1.5"/>
          <rect x="7" y="14" width="10" height="5" rx="1.5"/>
        </svg>
      </button>}
      {!offline && (pinnedCount ?? 0) > 0 && onUnpinAll && <button
        type="button" className="atlas-host-button atlas-quiet-icon"
        aria-label="取消本视图全部固定" title="取消当前视图全部节点固定位置"
        onClick={onUnpinAll}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 3l18 18M8 3h9l-1.5 3 .5 4 2 2q1 1 1 3M8.5 8.5 8 11l-2 2q-1 1-1 3h11m-4 0v6"/>
        </svg>
      </button>}
      <button type="button" className="atlas-host-button atlas-quiet-icon" aria-label={theme.dark ? '切换浅色模式' : '切换深色模式'} title={theme.dark ? '切换浅色模式' : '切换深色模式'} onClick={theme.toggle}><ToolIcon name={theme.dark ? 'sun' : 'moon'}/></button>
      {!offline && <button className="atlas-host-button atlas-refresh" aria-label="刷新地图" title="刷新地图" onClick={refresh}><ToolIcon name="refresh"/></button>}
      {saveStatus && <SaveStatus status={saveStatus}/>}
    </div></div>
  </header>
}
