import type { DockKind, DockOptsByKind, DockPane, DockPaneOf, SelRef, Tab } from '@/store/tabs'

/**
 * Props every dock pane (logs, terminal, graph, yaml, describe, edit, command) receives; `K` is
 * the kinds the component shows, which types `pane.opts`.
 * - `focused`: the dock has keyboard focus AND this pane is the visible one;
 *   pane-local shortcuts should be active only then (scope `dock:<id>`, LEVEL.panel).
 * - `visible`: the pane is the active one in the dock (it may still be unfocused).
 * - `onClose`: closes this pane (ends streams / sessions).
 */
export interface DockPaneProps<K extends DockKind = DockKind> {
  tab: Tab
  pane: { [P in K]: DockPaneOf<P> }[K]
  focused: boolean
  visible: boolean
  onClose: () => void
  /**
   * Changes the pane's options / target (container picker, graph re-rooting). Default: update the
   * dock pane. Layout Panes (features/layout) pass their own.
   */
  onUpdate?: (opts: Partial<DockOptsByKind[K]>, target?: SelRef) => void
  /** Pane key that holds focus for this pane (default `dock`; a Layout Pane passes its own key). */
  focusKey?: string
}

export function dockScope(pane: DockPane) {
  return `dock:${pane.id}`
}
