import { fleetOf } from './scope'
import { create } from 'zustand'
import { uid } from '@/lib/utils'
import { POD, sameKind, VIEW_GROUP, type KindId } from '@/lib/k8s'
import type { LayoutNode } from '@/gen/ketui/v1/services_pb'
import { isBookmarkedFilter } from './bookmarks'
import { back as goBack, go, withScope, type Page } from './pages'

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

/** One step of a Tab's back history (`store/pages.ts`). */
export type HistoryEntry = Page

/**
 * The options of each dock pane kind (the dock's registry: store side here, icon / title /
 * component in `features/dock/dockKinds.tsx`). A pane's `opts` is typed by its `type`.
 */
export interface DockOptsByKind {
  logs: {
    /** Container; '' = default, '*' = all. */
    container?: string
    /** For workload logs: a single pod name, or undefined for all pods. */
    pod?: string
    /** Bulk logs: more pods / workloads interleaved with `target` (LogsRequest.refs). */
    refs?: SelRef[]
  }
  exec: {
    container?: string
    command?: string[]
    /** Name typed in the Protected-Context confirmation. */
    confirm?: string
  }
  /** A debug container's terminal (US-9.3): attached to instead of exec'd into. */
  debug: {
    container: string
    debug: DebugInfo
    /** The pod's name when the Context is Protected (the attach session is checked against it). */
    confirm?: string
  }
  yaml: {
    /** A Secret: open with `data` decoded (US-7.10). */
    decode?: boolean
    /** The field docs side panel is open (US-7.12). */
    docs?: boolean
  }
  describe: Record<string, never>
  edit: {
    /** The field docs side panel is open (US-7.12). */
    docs?: boolean
  }
  graph: Record<string, never>
  /** Custom-command output (US-7.8). */
  command: {
    /** The runs shown (store/commands), one per resource. */
    runs: string[]
    /** The command's label. */
    label: string
    /** The command's id: a re-run on the same resources reuses the pane. */
    commandId: string
    /** More resources the command ran on, besides `target`. */
    refs?: SelRef[]
  }
}

export type DockKind = keyof DockOptsByKind

export interface DockPaneOf<K extends DockKind> {
  id: string
  type: K
  target: SelRef
  opts: DockOptsByKind[K]
  /**
   * A preview pane (US-5.10): the next pane of its type opened as a preview replaces it, so browsing
   * resources with `y` / `d` / `l` doesn't pile up panes. Pinning (`P`) keeps it.
   */
  preview?: boolean
}

/** One pane of the dock; `opts` follows `type`. */
export type DockPane = { [K in DockKind]: DockPaneOf<K> }[DockKind]
/** What `openDock` takes: a pane without its id. */
export type NewDockPane = { [K in DockKind]: Omit<DockPaneOf<K>, 'id'> }[DockKind]

/** A debug session's terminal (US-9.3). */
export interface DebugInfo {
  image: string
  /** What is debugged, e.g. `node/worker-1` or `pod/api-7f9c`. */
  of: string
  /** The pod is the Backend's throwaway Node debug pod, deleted when the session ends. */
  throwaway: boolean
}

export interface DockState {
  panes: DockPane[]
  active: string | null
  /** Fraction of the Tab height used by the dock (0.15–0.9). */
  size: number
  maximized: boolean
  /** Folded to its tab strip: panes stay open (shells, log streams keep running). */
  minimized: boolean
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
    dock: { panes: [], active: null, size: 0.45, maximized: false, minimized: false },
    edit: null,
  }
}

/** Same resource (context, then uid or namespace/name). */
export function sameSel(a: SelRef | undefined, b: SelRef | undefined): boolean {
  if (!a || !b) return a === b
  return a.context === b.context && (a.uid && b.uid ? a.uid === b.uid : a.name === b.name && a.namespace === b.namespace && sameKind(a.kind, b.kind))
}

/**
 * What starts over when a Tab's Contexts change: everything that names resources of the old
 * Contexts (selections, the back history, the dock, Linked Pane overrides, a Layout edit). The
 * view itself stays on purpose: the kind, filters, sort and Layout, so the same view can be read
 * on another cluster.
 */
function contextReset(): Pick<Tab, 'history' | 'selection' | 'overrides' | 'edit' | 'dock'> {
  return { history: [], selection: {}, overrides: {}, edit: null, dock: { panes: [], active: null, size: 0.45, maximized: false, minimized: false } }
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
  /**
   * Opens a copy of a Tab right after it: same Contexts, Namespace Scope, kind, filter, sort and
   * Layout. The name, back history, selections and dock stay with the original.
   */
  duplicate(id: string) {
    useTabs.setState((s) => {
      const i = s.tabs.findIndex((t) => t.id === id)
      if (i < 0) return s
      const { context, fleet, namespaces, primary, overrides, presets, drafts, sort } = s.tabs[i]
      const copy: Tab = { ...newTabState(context, namespaces), fleet, primary, overrides, presets, drafts, sort }
      return { tabs: [...s.tabs.slice(0, i + 1), copy, ...s.tabs.slice(i + 1)], activeId: copy.id }
    })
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
    patch(id, () => ({ context, fleet: undefined, namespaces, ...contextReset() }))
  },
  /** Sets a Tab's Contexts (US-3.5): two or more make it a fleet Tab, the first being `context`. */
  setContexts(id: string, contexts: string[], namespaces: string[]) {
    const fleet = fleetOf(contexts)
    const context = fleet?.[0] ?? contexts[0]
    if (!context) return
    patch(id, () => ({ context, fleet, namespaces, ...contextReset() }))
  },
  /** Changes the Namespace Scope: a step of the back history of its own (Esc restores the previous scope). */
  setNamespaces(id: string, namespaces: string[]) {
    patch(id, (t) => {
      const page = withScope(t, namespaces)
      // Linked Panes' overrides belong to the old scope.
      return page ? { ...go(t, page), overrides: {} } : null
    })
  },
  setOverride(id: string, pane: PaneId, namespaces: string[] | null) {
    patch(id, (t) => {
      const overrides = { ...t.overrides }
      if (namespaces === null) delete overrides[pane]
      else overrides[pane] = { namespaces }
      return { overrides }
    })
  },
  /**
   * Switches the Primary Pane kind (Command Bar, `:kind`), optionally with a Namespace Scope. A
   * bookmarked filter stays (US-5.12), except in Primary views (Problems must not hide any) and when
   * a resource is selected (the filter could hide it).
   */
  setPrimaryKind(id: string, kind: KindId, opts: { select?: SelRef; namespaces?: string[]; pushHistory?: boolean } = {}) {
    patch(id, (t) => {
      const keep = !opts.select && kind.group !== VIEW_GROUP && isBookmarkedFilter(t.primary.filter)
      return go(t, { kind, namespaces: opts.namespaces ?? t.namespaces, filter: keep ? t.primary.filter : undefined, selected: opts.select }, !!opts.pushHistory)
    })
  },
  /** Enter on a Linked Pane row (US-5.4). */
  drillIn(id: string, sel: SelRef) {
    patch(id, (t) => {
      // A drilled-in resource outside the scope stays visible through a pane override.
      const outside = sel.namespace && t.namespaces.length && !t.namespaces.includes(sel.namespace)
      const selected: SelRef = { context: sel.context, uid: sel.uid, name: sel.name, namespace: sel.namespace, kind: sel.kind }
      return go(t, { kind: sel.kind, namespaces: t.namespaces, override: outside ? [...t.namespaces, sel.namespace] : undefined, selected })
    })
  },
  /** Goes back `steps` pages of the back history (US-5.7), Namespace Scope included. */
  back(id: string, steps = 1): boolean {
    let did = false
    patch(id, (t) => {
      const next = goBack(t, steps)
      did = !!next
      return next
    })
    return did
  },
  /** Reopens a page from the page history (US-5.9), pushing the current one to the back history. */
  restore(id: string, page: { kind: KindId; namespaces: string[]; filter?: string; selected?: SelRef }) {
    patch(id, (t) => go(t, { kind: page.kind, namespaces: page.namespaces, filter: page.filter, selected: page.selected }))
  },
  select(id: string, pane: PaneId, sel: SelRef | undefined) {
    patch(id, (t) => {
      const cur = t.selection[pane]
      // Exact comparison: a selection by name gets its uid filled in once the row is found.
      if (
        cur?.context === sel?.context &&
        cur?.uid === sel?.uid &&
        cur?.name === sel?.name &&
        cur?.namespace === sel?.namespace &&
        cur?.container === sel?.container &&
        (cur === sel || (!!cur && !!sel && sameKind(cur.kind, sel.kind)))
      )
        return null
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
  /**
   * Opens a dock pane, or shows the same one if it is open. `preview` replaces the preview pane of
   * the same type, in place; `replaceSameType` replaces every pane of the type.
   */
  openDock(id: string, pane: NewDockPane, opts: { replaceSameType?: boolean; preview?: boolean } = {}) {
    patch(id, (t) => {
      // Some panes need room to be legible: grow the dock (never shrink it) when they open.
      const size = Math.max(t.dock.size, DOCK_MIN_SIZE[pane.type] ?? 0)
      const existing = t.dock.panes.find(
        (p) => p.type === pane.type && sameSel(p.target, pane.target) && sameKind(p.target.kind, pane.target.kind) && JSON.stringify(p.opts) === JSON.stringify(pane.opts),
      )
      if (existing) return { dock: { ...t.dock, size, active: existing.id, minimized: false }, focus: 'dock' }
      const np = { ...pane, id: uid('d'), ...(opts.preview ? { preview: true } : {}) } as DockPane
      const prev = opts.preview ? t.dock.panes.findIndex((p) => p.preview && p.type === pane.type) : -1
      let panes = prev >= 0 ? t.dock.panes.map((p, i) => (i === prev ? np : p)) : [...t.dock.panes, np]
      if (opts.replaceSameType) panes = panes.filter((p) => p.type !== pane.type || p.id === np.id)
      return { dock: { ...t.dock, size, panes, active: np.id, minimized: false }, focus: 'dock' }
    })
  },
  /** Changes a pane's options (of its own kind) and / or target. */
  updateDock<K extends DockKind>(id: string, dockId: string, opts: Partial<DockOptsByKind[K]>, target?: SelRef) {
    patch(id, (t) => ({
      dock: { ...t.dock, panes: t.dock.panes.map((p) => (p.id === dockId ? ({ ...p, opts: { ...p.opts, ...opts }, target: target ?? p.target } as DockPane) : p)) },
    }))
  },
  /** Keeps a preview pane: the next preview opens next to it. */
  pinDock(id: string, dockId: string) {
    patch(id, (t) => {
      if (!t.dock.panes.some((p) => p.id === dockId && p.preview)) return null
      return { dock: { ...t.dock, panes: t.dock.panes.map((p) => (p.id === dockId ? ({ ...p, preview: false } as DockPane) : p)) } }
    })
  },
  closeDock(id: string, dockId: string) {
    patch(id, (t) => {
      const idx = t.dock.panes.findIndex((p) => p.id === dockId)
      if (idx < 0) return null
      const panes = t.dock.panes.filter((p) => p.id !== dockId)
      const active = t.dock.active === dockId ? (panes[Math.min(idx, panes.length - 1)]?.id ?? null) : t.dock.active
      return {
        dock: { ...t.dock, panes, active, maximized: panes.length ? t.dock.maximized : false, minimized: panes.length ? t.dock.minimized : false },
        focus: panes.length ? t.focus : 'primary',
      }
    })
  },
  setDock(id: string, p: Partial<DockState>) {
    patch(id, (t) => ({ dock: { ...t.dock, ...p } }))
  },
  /** Fold the dock to its tab strip (focus goes back to the Primary Pane), or unfold and focus it. */
  toggleDockMinimized(id: string, minimized?: boolean) {
    patch(id, (t) => {
      if (!t.dock.panes.length) return null
      const min = minimized ?? !t.dock.minimized
      if (min === t.dock.minimized) return null
      return min
        ? { dock: { ...t.dock, minimized: true, maximized: false }, focus: t.focus === 'dock' ? 'primary' : t.focus }
        : { dock: { ...t.dock, minimized: false }, focus: 'dock' }
    })
  },
  /** Maximise the dock (unfolding it if minimised), or restore it to its split. */
  toggleDockMaximized(id: string) {
    patch(id, (t) => {
      if (!t.dock.panes.length) return null
      const max = t.dock.minimized || !t.dock.maximized
      return { dock: { ...t.dock, minimized: false, maximized: max }, focus: max ? 'dock' : t.focus }
    })
  },
}
