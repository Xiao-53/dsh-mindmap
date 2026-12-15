import { createContext, createElement, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react'

export type AtlasTheme = 'light' | 'dark'

export interface AtlasThemeState {
  theme: AtlasTheme
  dark: boolean
  toggle: () => void
}

const STORAGE_KEY = 'dsh-mindmap-offline-theme'
const listeners = new Set<() => void>()
let override: { hostTheme: AtlasTheme; theme: AtlasTheme } | undefined
let offlineOverride: AtlasTheme | undefined

function emit() {
  for (const listener of listeners) listener()
}

function readSystemDark(): boolean {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
}

function readOfflineOverride(): AtlasTheme | undefined {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
    return saved === 'light' || saved === 'dark' ? saved : undefined
  } catch {
    return undefined
  }
}

export function resolveAtlasTheme(offline = false, hostTheme: AtlasTheme = 'light'): AtlasTheme {
  if (!offline) return override?.hostTheme === hostTheme ? override.theme : hostTheme
  return offlineOverride ?? readOfflineOverride() ?? (readSystemDark() ? 'dark' : 'light')
}

export function toggleAtlasTheme(offline = false, hostTheme: AtlasTheme = 'light'): AtlasTheme {
  const current = resolveAtlasTheme(offline, hostTheme)
  const next = current === 'dark' ? 'light' : 'dark'
  if (offline) {
    offlineOverride = next
    try {
      localStorage?.setItem(STORAGE_KEY, next)
    } catch {
      // 忽略本地文件或受限上下文中的存储异常。
    }
  } else {
    override = { hostTheme, theme: next }
  }
  emit()
  return next
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function subscribeOffline(listener: () => void) {
  const unsubscribe = subscribe(listener)
  const query = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined
  query?.addEventListener?.('change', listener)
  return () => {
    query?.removeEventListener?.('change', listener)
    unsubscribe()
  }
}

const AtlasThemeContext = createContext<AtlasThemeState | undefined>(undefined)

export function AtlasThemeProvider({ value, children }: { value: AtlasThemeState; children: ReactNode }) {
  return createElement(AtlasThemeContext.Provider, { value }, children)
}

export function useAtlasTheme(offline = false, hostTheme?: AtlasTheme): AtlasThemeState {
  const theme = useSyncExternalStore(
    offline ? subscribeOffline : subscribe,
    () => resolveAtlasTheme(offline, hostTheme),
    () => hostTheme ?? 'light',
  )
  useEffect(() => {
    if (offline || !hostTheme || !override || override.hostTheme === hostTheme) return
    override = undefined
    emit()
  }, [offline, hostTheme])
  useEffect(() => {
    if (!offline || typeof document === 'undefined') return
    document.documentElement.style.colorScheme = theme
    document.documentElement.style.background = theme === 'dark' ? '#181715' : '#f6f2e9'
  }, [offline, theme])
  return {
    theme,
    dark: theme === 'dark',
    toggle: () => toggleAtlasTheme(offline, hostTheme),
  }
}

export function useAtlasThemeContext(): AtlasThemeState {
  const ctx = useContext(AtlasThemeContext)
  const fallback = useAtlasTheme(false)
  return ctx ?? fallback
}
