import { create } from 'zustand'
import { uid } from '@/lib/utils'
import { POD, sameKind, type KindId } from '@/lib/k8s'

/** Pane ids inside a Tab: the Primary Pane, Linked Panes by index (1-based), and the dock. */
export type PaneId = 'primary' | `linked:${number}` | 'dock'

/** A selected resource (plain data, so it can be stored and compared cheaply). */
export interface SelRef {
  uid: string
  name: string
  namespace: string
  kind: KindId
}

export interface HistoryEntry {
  kind: KindId
  selected?: SelRef
  filter: string
  override?: string[]
}

export type DockKind = 'logs' | 'exec' | 'yaml' | 'describe' | 'edit' | 'graph'

export interface DockOpts {
  container?: string
  command?: string[]
  /** For workload logs: a single pod name, or undefined for all pods. */
  pod?: string
  /** Name typed in the Protected-Context confirmation (exec). */
  confirm?: string
  /** Bulk logs: more pods / workloads interleaved with `target` (LogsRequest.refs). */
  refs?: SelRef[]
}

export interface DockPane {
  id: string
  type: DockKind
  target: SelRef
  opts: DockOpts
}

export interface DockState {
  panes: DockPane[]
  active: string | null
  /** Fraction of the Tab height used by the dock (0.15–0.9). */
  size: number
  maximized: boolean
}

export interface SortSpec {
  id: string
  desc: boolean
}

export interface Tab {
  id: string
  name?: string
  context: string
  /** Namespace Scope: empty = all namespaces. */
  namespaces: string[]
  primary: { kind: KindId; filter: string }
  /** Per-Pane Namespace Scope overrides; key is the pane index ("0" = primary). */
  overrides: Record<string, { namespaces: string[] }>
  /** Splitter sizes per Layout key. */
  splitters: Record<string, number[]>
  // ---- runtime only (not persisted) ----
  history: HistoryEntry[]
  focus: PaneId
  selection: Partial<Record<PaneId, SelRef>>
  filters: Partial<Record<PaneId, string>>
  sort: Record<string, SortSpec | undefined>
  dock: DockState
}

interface TabsState {
  tabs: Tab[]
  activeId: string | null
  hydrated: boolean
}

export const useTabs = create<TabsState>(() => ({ tabs: [], activeId: null, hydrated: false }))

/** Minimum dock height fraction when a pane of this type opens. */
export const DOCK_MIN_SIZE: Partial<Record<DockKind, number>> = { graph: 0.62 }

export function newTabState(context: string, namespaces: string[], kind: KindId = POD): Tab {
  return {
    id: uid('t'),
    context,
    namespaces,
    primary: { kind, filter: '' },
    overrides: {},
    splitters: {},
    history: [],
    focus: 'primary',
    selection: {},
    filters: {},
    sort: {},
    dock: { panes: [], active: null, size: 0.45, maximized: false },
  }
}

function patch(id: string, fn: (t: Tab) => Partial<Tab> | null) {
  useTabs.setState((s) => {
    let changed = false
    const tabs = s.tabs.map((t) => {
      if (t.id !== id) return t
      const p = fn(t)
      if (!p) return t
      changed = true
      return { ...t, ...p }
    })
    return changed ? { tabs } : s
  })
}

export function activeTab(): Tab | undefined {
  const s = useTabs.getState()
  return s.tabs.find((t) => t.id === s.activeId)
}

export function useActiveTab(): Tab | undefined {
  return useTabs((s) => s.tabs.find((t) => t.id === s.activeId))
}

export const tabActions = {
  hydrate(tabs: Tab[], activeId: string | null) {
    useTabs.setState({ tabs, activeId: activeId && tabs.some((t) => t.id === activeId) ? activeId : (tabs[0]?.id ?? null), hydrated: true })
  },
  add(tab: Tab) {
    useTabs.setState((s) => ({ tabs: [...s.tabs, tab], activeId: tab.id }))
  },
  close(id: string) {
    useTabs.setState((s) => {
      const idx = s.tabs.findIndex((t) => t.id === id)
      if (idx < 0) return s
      const tabs = s.tabs.filter((t) => t.id !== id)
      let activeId = s.activeId
      if (activeId === id) activeId = tabs[Math.min(idx, tabs.length - 1)]?.id ?? null
      return { tabs, activeId }
    })
  },
  activate(id: string) {
    useTabs.setState({ activeId: id })
  },
  activateIndex(i: number) {
    const t = useTabs.getState().tabs[i]
    if (t) useTabs.setState({ activeId: t.id })
  },
  cycle(delta: number) {
    const s = useTabs.getState()
    if (!s.tabs.length) return
    const i = s.tabs.findIndex((t) => t.id === s.activeId)
    const n = (i + delta + s.tabs.length) % s.tabs.length
    useTabs.setState({ activeId: s.tabs[n].id })
  },
  move(id: string, toIndex: number) {
    useTabs.setState((s) => {
      const from = s.tabs.findIndex((t) => t.id === id)
      if (from < 0) return s
      const tabs = [...s.tabs]
      const [t] = tabs.splice(from, 1)
      tabs.splice(Math.max(0, Math.min(tabs.length, toIndex)), 0, t)
      return { tabs }
    })
  },
  rename(id: string, name: string) {
    patch(id, () => ({ name: name.trim() || undefined }))
  },
  setContext(id: string, context: string, namespaces: string[]) {
    patch(id, () => ({ context, namespaces, history: [], selection: {}, overrides: {}, dock: { panes: [], active: null, size: 0.45, maximized: false } }))
  },
  setNamespaces(id: string, namespaces: string[]) {
    patch(id, () => ({ namespaces, selection: {}, overrides: {} }))
  },
  setOverride(id: string, paneIndex: number, namespaces: string[] | null) {
    patch(id, (t) => {
      const overrides = { ...t.overrides }
      if (namespaces === null) delete overrides[String(paneIndex)]
      else overrides[String(paneIndex)] = { namespaces }
      return { overrides }
    })
  },
  /** Switches the Primary Pane kind (Command Bar, `:kind`). */
  setPrimaryKind(id: string, kind: KindId, opts: { select?: SelRef; namespaces?: string[]; pushHistory?: boolean } = {}) {
    patch(id, (t) => {
      const history = opts.pushHistory
        ? [...t.history, { kind: t.primary.kind, selected: t.selection.primary, filter: t.primary.filter, override: t.overrides['0']?.namespaces }].slice(-50)
        : t.history
      const overrides = { ...t.overrides }
      delete overrides['0']
      return {
        primary: { kind, filter: '' },
        namespaces: opts.namespaces ?? t.namespaces,
        selection: opts.select ? { primary: opts.select } : {},
        filters: {},
        overrides,
        history,
        focus: 'primary',
      }
    })
  },
  /** Enter on a Linked Pane row (US-5.4). */
  drillIn(id: string, sel: SelRef) {
    patch(id, (t) => {
      const entry: HistoryEntry = { kind: t.primary.kind, selected: t.selection.primary, filter: t.primary.filter, override: t.overrides['0']?.namespaces }
      const overrides = { ...t.overrides }
      delete overrides['0']
      // A drilled-in resource outside the scope stays visible through a pane override.
      if (sel.namespace && t.namespaces.length && !t.namespaces.includes(sel.namespace)) {
        overrides['0'] = { namespaces: [...t.namespaces, sel.namespace] }
      }
      return {
        history: [...t.history, entry].slice(-50),
        primary: { kind: sel.kind, filter: '' },
        selection: { primary: sel },
        filters: {},
        overrides,
        focus: 'primary',
      }
    })
  },
  back(id: string): boolean {
    let did = false
    patch(id, (t) => {
      const last = t.history[t.history.length - 1]
      if (!last) return null
      did = true
      const overrides = { ...t.overrides }
      if (last.override) overrides['0'] = { namespaces: last.override }
      else delete overrides['0']
      return {
        history: t.history.slice(0, -1),
        primary: { kind: last.kind, filter: last.filter },
        selection: last.selected ? { primary: last.selected } : {},
        filters: {},
        overrides,
        focus: 'primary',
      }
    })
    return did
  },
  select(id: string, pane: PaneId, sel: SelRef | undefined) {
    patch(id, (t) => {
      const cur = t.selection[pane]
      if (cur?.uid === sel?.uid && cur?.name === sel?.name) return null
      return { selection: { ...t.selection, [pane]: sel } }
    })
  },
  focus(id: string, pane: PaneId) {
    patch(id, (t) => (t.focus === pane ? null : { focus: pane }))
  },
  setFilter(id: string, pane: PaneId, filter: string) {
    patch(id, (t) => {
      if (pane === 'primary') return t.primary.filter === filter ? null : { primary: { ...t.primary, filter } }
      return (t.filters[pane] ?? '') === filter ? null : { filters: { ...t.filters, [pane]: filter } }
    })
  },
  setSort(id: string, key: string, sort: SortSpec | undefined) {
    patch(id, (t) => ({ sort: { ...t.sort, [key]: sort } }))
  },
  setSplitter(id: string, key: string, sizes: number[]) {
    patch(id, (t) => ({ splitters: { ...t.splitters, [key]: sizes } }))
  },
  openDock(id: string, pane: Omit<DockPane, 'id'>, opts: { replaceSameType?: boolean } = {}) {
    patch(id, (t) => {
      // Some panes need room to be legible: grow the dock (never shrink it) when they open.
      const size = Math.max(t.dock.size, DOCK_MIN_SIZE[pane.type] ?? 0)
      const existing = t.dock.panes.find(
        (p) => p.type === pane.type && p.target.uid === pane.target.uid && sameKind(p.target.kind, pane.target.kind) && JSON.stringify(p.opts) === JSON.stringify(pane.opts),
      )
      if (existing) return { dock: { ...t.dock, size, active: existing.id }, focus: 'dock' }
      const np: DockPane = { ...pane, id: uid('d') }
      let panes = [...t.dock.panes, np]
      if (opts.replaceSameType) panes = panes.filter((p) => p.type !== pane.type || p.id === np.id)
      return { dock: { ...t.dock, size, panes, active: np.id }, focus: 'dock' }
    })
  },
  updateDock(id: string, dockId: string, opts: Partial<DockOpts>, target?: SelRef) {
    patch(id, (t) => ({
      dock: { ...t.dock, panes: t.dock.panes.map((p) => (p.id === dockId ? { ...p, opts: { ...p.opts, ...opts }, target: target ?? p.target } : p)) },
    }))
  },
  closeDock(id: string, dockId: string) {
    patch(id, (t) => {
      const idx = t.dock.panes.findIndex((p) => p.id === dockId)
      if (idx < 0) return null
      const panes = t.dock.panes.filter((p) => p.id !== dockId)
      const active = t.dock.active === dockId ? (panes[Math.min(idx, panes.length - 1)]?.id ?? null) : t.dock.active
      return { dock: { ...t.dock, panes, active, maximized: panes.length ? t.dock.maximized : false }, focus: panes.length ? t.focus : 'primary' }
    })
  },
  setDock(id: string, p: Partial<DockState>) {
    patch(id, (t) => ({ dock: { ...t.dock, ...p } }))
  },
}
