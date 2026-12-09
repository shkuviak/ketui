import { create } from 'zustand'
import { uid } from '@/lib/utils'
import { POD, sameKind, type KindId } from '@/lib/k8s'
import type { LayoutNode } from '@/gen/ketui/v1/services_pb'

/**
 * Pane keys inside a Tab: `primary` for the Primary Pane (whatever its id in the Layout), the
 * Layout pane id for the other Panes (see `paneKey` in features/layout), and `dock`.
 */
export type PaneId = string

/**
 * A resource: plain data, so it can be stored and compared cheaply. It names its own Context:
 * actions, dock panes and Linked Panes use it, never the Tab's (a fleet Tab mixes Contexts).
 */
export interface SelRef {
  context: string
  uid: string
  name: string
  namespace: string
  kind: KindId
  /** A `containers` Pane's selection: the pod plus the container under the cursor. */
  container?: string
}

/** Unsaved Tab tweaks of one kind's Layout (technical-specs §8.4). */
export interface LayoutDraft {
  preset: string
  root: LayoutNode
}

/** Picker open in layout edit mode. `fresh`: the Pane was just split off and has no view yet. */
export type EditPicker = { type: 'view'; fresh?: boolean } | { type: 'source' } | { type: 'columns' }

/** Layout edit mode (user-specs §16.3), runtime only. Works on a copy of the Layout in effect. */
export interface LayoutEdit {
  kindKey: string
  preset: string
  root: LayoutNode
  /** Focused Pane id (Layout ids, not Pane keys). */
  focus: string
  picker: EditPicker | null
  /** Mouse drag of a Pane header onto another Pane's edge. */
  drag: { id: string; over?: { target: string; edge: 'left' | 'right' | 'top' | 'bottom' } } | null
}

export interface HistoryEntry {
  kind: KindId
  selected?: SelRef
  filter?: string
  override?: string[]
}

export type DockKind = 'logs' | 'exec' | 'yaml' | 'describe' | 'edit' | 'graph' | 'command'

export interface DockOpts {
  container?: string
  command?: string[]
  /** For workload logs: a single pod name, or undefined for all pods. */
  pod?: string
  /** Name typed in the Protected-Context confirmation (exec). */
  confirm?: string
  /** Bulk logs: more pods / workloads interleaved with `target` (LogsRequest.refs). */
  refs?: SelRef[]
  /** Custom-command output: the runs shown (store/commands), one per resource (US-7.8). */
  runs?: string[]
  /** Custom-command output: the command's label. */
  label?: string
  /** YAML view of a Secret: open with `data` decoded (US-7.10). */
  decode?: boolean
  /** YAML / edit pane: the field docs side panel is open (US-7.12). */
  docs?: boolean
  /** Custom-command output: the command's id (a re-run on the same resources reuses the pane). */
  commandId?: string
  /** Terminal: a debug container (US-9.3), attached to instead of exec'd into. */
  debug?: DebugInfo
}

/** A debug session's terminal (US-9.3). */
export interface DebugInfo {
  image: string
  /** What is debugged, e.g. `node/worker-1` or `pod/api-7f9c`. */
  of: string
  /** The pod is the Backend's throwaway Node debug pod, deleted when the session ends. */
  throwaway: boolean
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
  /**
   * The Tab's Context. In a fleet Tab, its first member: kinds, columns, the namespace list and
   * the Command Bar's kinds come from it.
   */
  context: string
  /**
   * Fleet Tab (user-specs US-3.5): every member Context, `context` first, at least two. Its
   * Primary Pane shows their resources together. Undefined for a one-Context Tab.
   */
  fleet?: string[]
  /** Namespace Scope: empty = all namespaces. */
  namespaces: string[]
  /** `filter` undefined = the Layout's default filter for the Primary Pane. */
  primary: { kind: KindId; filter?: string }
  /** Per-Pane Namespace Scope overrides, by Pane key (`primary` = the Primary Pane). */
  overrides: Record<string, { namespaces: string[] }>
  /** Chosen Layout Preset per kind (kindKey). */
  presets: Record<string, string>
  /** Unsaved Layout tweaks per kind (kindKey). */
  drafts: Record<string, LayoutDraft>
  // ---- runtime only (not persisted) ----
  history: HistoryEntry[]
  focus: PaneId
  /** Cursor row per Pane key (technical-specs §8.4.1). */
  selection: Partial<Record<PaneId, SelRef>>
  /** Filter per Pane key; missing = the Layout's default filter. */
  filters: Partial<Record<PaneId, string>>
  /** Sort of non-Layout tables (the Problems view). Layout tables keep their sort in the Layout. */
  sort: Record<string, SortSpec | undefined>
  dock: DockState
  edit: LayoutEdit | null
}

interface TabsState {
  tabs: Tab[]
  activeId: string | null
  hydrated: boolean
}

export const useTabs = create<TabsState>(() => ({ tabs: [], activeId: null, hydrated: false }))

/** Minimum dock height fraction when a pane of this type opens. */
export const DOCK_MIN_SIZE: Partial<Record<DockKind, number>> = { graph: 0.62 }

/** Every Context a Tab shows: the fleet members, or its one Context. */
export function tabContexts(tab: Pick<Tab, 'context' | 'fleet'>): string[] {
  return tab.fleet ?? [tab.context]
}

/** A Tab's Context for labels: `prod-eu`, or `prod-eu +2` for a fleet Tab. */
export function tabContextLabel(tab: Pick<Tab, 'context' | 'fleet'>): string {
  return tab.fleet ? `${tab.fleet[0]} +${tab.fleet.length - 1}` : tab.context
}

/** Normalises a member list: unique, non-empty; a single Context is not a fleet. */
export function fleetOf(contexts: readonly string[]): string[] | undefined {
  const list = [...new Set(contexts.filter(Boolean))]
  return list.length > 1 ? list : undefined
}

export function newTabState(context: string, namespaces: string[], kind: KindId = POD): Tab {
  return {
    id: uid('t'),
    context,
    namespaces,
    primary: { kind },
    overrides: {},
    presets: {},
    drafts: {},
    history: [],
    focus: 'primary',
    selection: {},
    filters: {},
    sort: {},
    dock: { panes: [], active: null, size: 0.45, maximized: false },
    edit: null,
  }
}

/** Same resource (context, then uid or namespace/name). */
export function sameSel(a: SelRef | undefined, b: SelRef | undefined): boolean {
  if (!a || !b) return a === b
  return a.context === b.context && (a.uid && b.uid ? a.uid === b.uid : a.name === b.name && a.namespace === b.namespace && sameKind(a.kind, b.kind))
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
  /** Points the Tab at one Context (a fleet Tab stops being one). */
  setContext(id: string, context: string, namespaces: string[]) {
    patch(id, () => ({ context, fleet: undefined, namespaces, history: [], selection: {}, overrides: {}, edit: null, dock: { panes: [], active: null, size: 0.45, maximized: false } }))
  },
  /**
   * Sets a Tab's Contexts (US-3.5): two or more make it a fleet Tab, the first being `context`.
   * Like switching Context, selections, history, overrides and the dock start over.
   */
  setContexts(id: string, contexts: string[], namespaces: string[]) {
    const fleet = fleetOf(contexts)
    const context = fleet?.[0] ?? contexts[0]
    if (!context) return
    patch(id, () => ({ context, fleet, namespaces, history: [], selection: {}, overrides: {}, edit: null, dock: { panes: [], active: null, size: 0.45, maximized: false } }))
  },
  setNamespaces(id: string, namespaces: string[]) {
    patch(id, () => ({ namespaces, selection: {}, overrides: {} }))
  },
  setOverride(id: string, pane: PaneId, namespaces: string[] | null) {
    patch(id, (t) => {
      const overrides = { ...t.overrides }
      if (namespaces === null) delete overrides[pane]
      else overrides[pane] = { namespaces }
      return { overrides }
    })
  },
  /** Switches the Primary Pane kind (Command Bar, `:kind`). */
  setPrimaryKind(id: string, kind: KindId, opts: { select?: SelRef; namespaces?: string[]; pushHistory?: boolean } = {}) {
    patch(id, (t) => {
      const history = opts.pushHistory
        ? [...t.history, { kind: t.primary.kind, selected: t.selection.primary, filter: t.primary.filter, override: t.overrides.primary?.namespaces }].slice(-50)
        : t.history
      const overrides = { ...t.overrides }
      delete overrides.primary
      return {
        primary: { kind },
        edit: null,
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
      const entry: HistoryEntry = { kind: t.primary.kind, selected: t.selection.primary, filter: t.primary.filter, override: t.overrides.primary?.namespaces }
      const overrides = { ...t.overrides }
      delete overrides.primary
      // A drilled-in resource outside the scope stays visible through a pane override.
      if (sel.namespace && t.namespaces.length && !t.namespaces.includes(sel.namespace)) {
        overrides.primary = { namespaces: [...t.namespaces, sel.namespace] }
      }
      return {
        history: [...t.history, entry].slice(-50),
        primary: { kind: sel.kind },
        edit: null,
        selection: { primary: { context: sel.context, uid: sel.uid, name: sel.name, namespace: sel.namespace, kind: sel.kind } },
        filters: {},
        overrides,
        focus: 'primary',
      }
    })
  },
  /** Goes back `steps` entries of the drill-in / navigation history (US-5.7). */
  back(id: string, steps = 1): boolean {
    let did = false
    patch(id, (t) => {
      const n = Math.min(Math.max(1, steps), t.history.length)
      const last = t.history[t.history.length - n]
      if (!last) return null
      did = true
      const overrides = { ...t.overrides }
      if (last.override) overrides.primary = { namespaces: last.override }
      else delete overrides.primary
      return {
        history: t.history.slice(0, -n),
        edit: null,
        primary: { kind: last.kind, filter: last.filter },
        selection: last.selected ? { primary: last.selected } : {},
        filters: {},
        overrides,
        focus: 'primary',
      }
    })
    return did
  },
  /** Reopens a page from the page history (US-5.9), pushing the current one to the back history. */
  restore(id: string, page: { kind: KindId; namespaces: string[]; filter?: string; selected?: SelRef }) {
    patch(id, (t) => {
      const entry: HistoryEntry = { kind: t.primary.kind, selected: t.selection.primary, filter: t.primary.filter, override: t.overrides.primary?.namespaces }
      const overrides = { ...t.overrides }
      delete overrides.primary
      return {
        history: [...t.history, entry].slice(-50),
        namespaces: page.namespaces,
        primary: { kind: page.kind, filter: page.filter },
        edit: null,
        selection: page.selected ? { primary: page.selected } : {},
        filters: {},
        overrides,
        focus: 'primary',
      }
    })
  },
  select(id: string, pane: PaneId, sel: SelRef | undefined) {
    patch(id, (t) => {
      const cur = t.selection[pane]
      // Exact comparison: a selection by name gets its uid filled in once the row is found.
      if (cur?.context === sel?.context && cur?.uid === sel?.uid && cur?.name === sel?.name && cur?.namespace === sel?.namespace && cur?.container === sel?.container) return null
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
  /** Chooses a kind's Layout Preset for this Tab (US-16.5). */
  setPreset(id: string, kindKey: string, name: string) {
    patch(id, (t) => (t.presets[kindKey] === name ? null : { presets: { ...t.presets, [kindKey]: name } }))
  },
  /** Sets (or clears with null) a kind's unsaved Layout tweaks. */
  setDraft(id: string, kindKey: string, draft: LayoutDraft | null) {
    patch(id, (t) => {
      if (!draft && !t.drafts[kindKey]) return null
      const drafts = { ...t.drafts }
      if (draft) drafts[kindKey] = draft
      else delete drafts[kindKey]
      return { drafts }
    })
  },
  setEdit(id: string, edit: LayoutEdit | null) {
    patch(id, (t) => (t.edit === edit ? null : { edit }))
  },
  updateEdit(id: string, fn: (e: LayoutEdit) => Partial<LayoutEdit> | null) {
    patch(id, (t) => {
      if (!t.edit) return null
      const p = fn(t.edit)
      return p ? { edit: { ...t.edit, ...p } } : null
    })
  },
  openDock(id: string, pane: Omit<DockPane, 'id'>, opts: { replaceSameType?: boolean } = {}) {
    patch(id, (t) => {
      // Some panes need room to be legible: grow the dock (never shrink it) when they open.
      const size = Math.max(t.dock.size, DOCK_MIN_SIZE[pane.type] ?? 0)
      const existing = t.dock.panes.find(
        (p) => p.type === pane.type && sameSel(p.target, pane.target) && sameKind(p.target.kind, pane.target.kind) && JSON.stringify(p.opts) === JSON.stringify(pane.opts),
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
