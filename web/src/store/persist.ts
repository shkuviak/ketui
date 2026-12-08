import { api } from '@/api/client'
import type { KindId } from '@/lib/k8s'
import { newTabState, useTabs, type Tab } from './tabs'
import { useUi, ui, type Theme } from './ui'

/** ui_state_json, version 1 (technical-specs §8.4). */
export interface UiStateV1 {
  v: 1
  activeTab: string
  tabs: Array<{
    id: string
    name?: string
    context: string
    namespaces: string[]
    primary: { kind: KindId; filter?: string }
    overrides?: Record<string, { namespaces: string[] }>
    splitters?: Record<string, number[]>
  }>
  theme?: Theme
}

export function serializeState(tabs: Tab[], activeId: string | null, theme: Theme): string {
  const s: UiStateV1 = {
    v: 1,
    activeTab: activeId ?? '',
    tabs: tabs.map((t) => ({
      id: t.id,
      ...(t.name ? { name: t.name } : {}),
      context: t.context,
      namespaces: t.namespaces,
      primary: { kind: t.primary.kind, ...(t.primary.filter ? { filter: t.primary.filter } : {}) },
      ...(Object.keys(t.overrides).length ? { overrides: t.overrides } : {}),
      ...(Object.keys(t.splitters).length ? { splitters: t.splitters } : {}),
    })),
    theme,
  }
  return JSON.stringify(s)
}

function isKind(k: unknown): k is KindId {
  return !!k && typeof k === 'object' && typeof (k as KindId).kind === 'string' && typeof (k as KindId).group === 'string'
}

/** Parses ui_state_json; returns null for empty/unknown/corrupt input. */
export function parseState(json: string): { tabs: Tab[]; activeId: string | null; theme?: Theme } | null {
  if (!json) return null
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || (raw as { v?: unknown }).v !== 1) return null
  const s = raw as UiStateV1
  if (!Array.isArray(s.tabs)) return null
  const tabs: Tab[] = []
  for (const t of s.tabs) {
    if (!t || typeof t.context !== 'string' || !isKind(t.primary?.kind)) continue
    const tab = newTabState(t.context, Array.isArray(t.namespaces) ? t.namespaces.filter((n) => typeof n === 'string') : [], t.primary.kind)
    tab.id = typeof t.id === 'string' && t.id ? t.id : tab.id
    if (t.name) tab.name = String(t.name)
    tab.primary.filter = typeof t.primary.filter === 'string' ? t.primary.filter : ''
    if (t.overrides && typeof t.overrides === 'object') tab.overrides = t.overrides
    if (t.splitters && typeof t.splitters === 'object') tab.splitters = t.splitters
    tabs.push(tab)
  }
  const theme = s.theme === 'light' || s.theme === 'dark' || s.theme === 'system' ? s.theme : undefined
  return { tabs, activeId: s.activeTab || null, theme }
}

export async function loadState(): Promise<ReturnType<typeof parseState>> {
  try {
    const res = await api().state.getState({})
    return parseState(res.uiStateJson)
  } catch {
    return null
  }
}

/** Saves the UI state through StateService, debounced by 1s. */
export function startStateSaver(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = ''
  const flush = () => {
    const s = useTabs.getState()
    if (!s.hydrated) return
    const json = serializeState(s.tabs, s.activeId, useUi.getState().theme)
    if (json === last) return
    last = json
    api()
      .state.saveState({ uiStateJson: json })
      .catch(() => {
        last = '' // retry on next change
      })
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(flush, 1000)
  }
  const u1 = useTabs.subscribe(schedule)
  const u2 = useUi.subscribe((s, p) => {
    if (s.theme !== p.theme) schedule()
  })
  const onHide = () => {
    clearTimeout(timer)
    flush()
  }
  window.addEventListener('pagehide', onHide)
  return () => {
    u1()
    u2()
    window.removeEventListener('pagehide', onHide)
    clearTimeout(timer)
  }
}

export function applyLoadedTheme(theme: Theme | undefined) {
  if (theme) ui.setTheme(theme)
}
