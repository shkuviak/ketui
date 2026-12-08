import type { DockOpts, DockPane, SelRef, Tab } from '@/store/tabs'

/**
 * Props every dock pane (logs, terminal, graph, yaml, describe, edit) receives.
 * - `focused`: the dock has keyboard focus AND this pane is the visible one;
 *   pane-local shortcuts should be active only then (scope `dock:<id>`, LEVEL.panel).
 * - `visible`: the pane is the active one in the dock (it may still be unfocused).
 * - `onClose`: closes this pane (ends streams / sessions).
 */
export interface DockPaneProps {
  tab: Tab
  pane: DockPane
  focused: boolean
  visible: boolean
  onClose: () => void
  /**
   * Changes the pane's options / target (container picker, graph re-rooting). Default: update the
   * dock pane. Layout Panes (features/layout) pass their own.
   */
  onUpdate?: (opts: Partial<DockOpts>, target?: SelRef) => void
  /** Pane key that holds focus for this pane (default `dock`; a Layout Pane passes its own key). */
  focusKey?: string
}

export function dockScope(pane: DockPane) {
  return `dock:${pane.id}`
}
