import { api } from '@/api/client'
import { useInvestigations, type Entry, type Investigation } from './investigations'
import type { KindId } from '@/lib/k8s'
import { fleetOf, newTabState, useTabs, type Tab } from './tabs'
import { useUi, ui, type Theme } from './ui'
import type { JsonValue } from '@bufbuild/protobuf'
import { treeFromJson, treeToJson } from '@/features/layout/tree'
import { MAX_VISITS, useVisits, type Visit } from './visits'

/** ui_state_json, version 1 (before customisable Layouts). Only read, for migration. */
export interface UiStateV1 {
  v: 1
  activeTab: string
  tabs: Array<{
    id: string
    name?: string
    context: string
    namespaces: string[]
    primary: { kind: KindId; filter?: string }
    /** Keyed by pane index ("0" = the Primary Pane). */
    overrides?: Record<string, { namespaces: string[] }>
    splitters?: Record<string, number[]>
  }>
  theme?: Theme
}

/** ui_state_json, version 2 (technical-specs §8.4). */
export interface UiStateV2 {
  v: 2
  activeTab: string
  tabs: Array<{
    id: string
    name?: string
    context: string
    /** Fleet Tab members, `context` first (US-3.5). Optional: absent for one-Context Tabs. */
    fleet?: string[]
    namespaces: string[]
    primary: { kind: KindId; filter?: string }
    /** Keyed by Pane key (`primary` = the Primary Pane, else the Layout pane id). */
    overrides?: Record<string, { namespaces: string[] }>
    presets?: Record<string, string>
    drafts?: Record<string, { preset: string; root: JsonValue }>
  }>
  theme?: Theme
  /** Page history, most recent first (US-5.9). Optional: older saves have none. */
  visits?: Visit[]
  /** Investigation journals, most recent first, and the running one's id (US-19). */
  investigations?: Investigation[]
  activeInvestigation?: string
}

export function serializeState(tabs: Tab[], activeId: string | null, theme: Theme, visits: Visit[] = [], journals: { list: Investigation[]; active: string | null } = { list: [], active: null }): string {
  const s: UiStateV2 = {
    v: 2,
    activeTab: activeId ?? '',
    tabs: tabs.map((t) => {
      const drafts = Object.entries(t.drafts)
      return {
        id: t.id,
        ...(t.name ? { name: t.name } : {}),
        context: t.context,
        ...(t.fleet ? { fleet: t.fleet } : {}),
        namespaces: t.namespaces,
        primary: { kind: t.primary.kind, ...(t.primary.filter !== undefined ? { filter: t.primary.filter } : {}) },
        ...(Object.keys(t.overrides).length ? { overrides: t.overrides } : {}),
        ...(Object.keys(t.presets).length ? { presets: t.presets } : {}),
        ...(drafts.length ? { drafts: Object.fromEntries(drafts.map(([k, d]) => [k, { preset: d.preset, root: treeToJson(d.root) }])) } : {}),
      }
    }),
    theme,
    ...(visits.length ? { visits } : {}),
  }
  if (journals.list.length) {
    s.investigations = journals.list
    if (journals.active) s.activeInvestigation = journals.active
  }
  return JSON.stringify(s)
}

function isKind(k: unknown): k is KindId {
  return !!k && typeof k === 'object' && typeof (k as KindId).kind === 'string' && typeof (k as KindId).group === 'string'
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function nsOverrides(v: unknown): Record<string, { namespaces: string[] }> {
  const out: Record<string, { namespaces: string[] }> = {}
  if (!isRecord(v)) return out
  for (const [k, o] of Object.entries(v)) {
    if (isRecord(o) && Array.isArray(o.namespaces)) out[k] = { namespaces: o.namespaces.filter((n): n is string => typeof n === 'string') }
  }
  return out
}

/**
 * Migrates v1 to v2: the Primary Pane's override (index "0") becomes `primary`; Linked Pane
 * overrides (never set by the UI) and splitter positions are dropped; every Tab starts on the
 * default preset.
 */
export function migrateV1(s: UiStateV1): UiStateV2 {
  return {
    v: 2,
    activeTab: s.activeTab,
    theme: s.theme,
    tabs: (Array.isArray(s.tabs) ? s.tabs : []).map((t) => {
      const o = nsOverrides(t?.overrides)
      return { id: t?.id, name: t?.name, context: t?.context, namespaces: t?.namespaces, primary: t?.primary, ...(o['0'] ? { overrides: { primary: o['0'] } } : {}) }
    }),
  }
}

/** Saved fleet members: strings, `context` first, two or more; anything else is no fleet. */
function parseFleet(v: unknown, context: string): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const fleet = fleetOf(v.filter((c): c is string => typeof c === 'string'))
  return fleet?.[0] === context ? fleet : undefined
}

/** A saved selected resource. Saves from before fleet Tabs have no `context`: it is the visit's. */
function parseSel(v: unknown, context: string): Visit['selected'] {
  if (!(isRecord(v) && typeof v.uid === 'string' && typeof v.name === 'string' && typeof v.namespace === 'string' && isKind(v.kind))) return undefined
  return { context: typeof v.context === 'string' && v.context ? v.context : context, uid: v.uid, name: v.name, namespace: v.namespace, kind: v.kind }
}

/** Keeps the well-formed saved visits. */
/** Investigations from a save: entries without a time or text are dropped. */
export function parseInvestigations(v: unknown): Investigation[] {
  if (!Array.isArray(v)) return []
  const out: Investigation[] = []
  for (const x of v) {
    if (!x || typeof x !== 'object') continue
    const i = x as Partial<Investigation>
    if (typeof i.id !== 'string' || typeof i.title !== 'string' || typeof i.startedAt !== 'number' || !Array.isArray(i.entries)) continue
    const entries = i.entries.filter((e): e is Entry => !!e && typeof e === 'object' && typeof e.at === 'number' && typeof e.text === 'string' && typeof e.kind === 'string' && typeof e.id === 'string')
    out.push({ id: i.id, title: i.title, ...(typeof i.ticket === 'string' ? { ticket: i.ticket } : {}), startedAt: i.startedAt, ...(typeof i.endedAt === 'number' ? { endedAt: i.endedAt } : {}), entries })
  }
  return out
}

export function parseVisits(v: unknown): Visit[] {
  if (!Array.isArray(v)) return []
  const out: Visit[] = []
  for (const e of v) {
    if (!isRecord(e) || typeof e.context !== 'string' || !isKind(e.kind) || !Array.isArray(e.namespaces)) continue
    const selected = parseSel(e.selected, e.context)
    const fleet = parseFleet(e.fleet, e.context)
    out.push({
      context: e.context,
      ...(fleet ? { fleet } : {}),
      kind: e.kind,
      namespaces: e.namespaces.filter((n): n is string => typeof n === 'string'),
      ...(typeof e.filter === 'string' ? { filter: e.filter } : {}),
      ...(selected ? { selected } : {}),
      at: typeof e.at === 'number' ? e.at : 0,
    })
    if (out.length >= MAX_VISITS) break
  }
  return out
}

/** Parses ui_state_json (v2, or v1 migrated); returns null for empty/unknown/corrupt input. */
export function parseState(json: string): { tabs: Tab[]; activeId: string | null; theme?: Theme; visits: Visit[]; investigations: Investigation[]; activeInvestigation: string | null } | null {
  if (!json) return null
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  let s: UiStateV2
  if (raw.v === 1) s = migrateV1(raw as unknown as UiStateV1)
  else if (raw.v === 2) s = raw as unknown as UiStateV2
  else return null
  if (!Array.isArray(s.tabs)) return null
  const tabs: Tab[] = []
  for (const t of s.tabs) {
    if (!t || typeof t.context !== 'string' || !isKind(t.primary?.kind)) continue
    const tab = newTabState(t.context, Array.isArray(t.namespaces) ? t.namespaces.filter((n) => typeof n === 'string') : [], t.primary.kind)
    tab.fleet = parseFleet(t.fleet, t.context)
    tab.id = typeof t.id === 'string' && t.id ? t.id : tab.id
    if (t.name) tab.name = String(t.name)
    if (typeof t.primary.filter === 'string') tab.primary.filter = t.primary.filter
    tab.overrides = nsOverrides(t.overrides)
    if (isRecord(t.presets)) for (const [k, v] of Object.entries(t.presets)) if (typeof v === 'string') tab.presets[k] = v
    if (isRecord(t.drafts)) {
      for (const [k, d] of Object.entries(t.drafts)) {
        if (!isRecord(d) || typeof d.preset !== 'string') continue
        const root = treeFromJson(d.root)
        if (root) tab.drafts[k] = { preset: d.preset, root }
      }
    }
    tabs.push(tab)
  }
  const theme = s.theme === 'light' || s.theme === 'dark' || s.theme === 'system' ? s.theme : undefined
  return { tabs, activeId: s.activeTab || null, theme, visits: parseVisits(s.visits), investigations: parseInvestigations(s.investigations), activeInvestigation: typeof s.activeInvestigation === 'string' ? s.activeInvestigation : null }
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
    const json = serializeState(s.tabs, s.activeId, useUi.getState().theme, useVisits.getState().visits, useInvestigations.getState())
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
  const u3 = useVisits.subscribe(schedule)
  const u4 = useInvestigations.subscribe(schedule)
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
    u3()
    u4()
    window.removeEventListener('pagehide', onHide)
    clearTimeout(timer)
  }
}

export function applyLoadedTheme(theme: Theme | undefined) {
  if (theme) ui.setTheme(theme)
}
