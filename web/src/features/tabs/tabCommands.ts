import { isDockPaneDirty } from '@/features/editor/dirty'
import { useCluster } from '@/store/cluster'
import { newTabState, tabActions, useTabs } from '@/store/tabs'

export function defaultNamespacesFor(context: string): string[] {
  const c = useCluster.getState().contexts.find((x) => x.name === context)
  return [c?.defaultNamespace || 'default']
}

/** New Tab on a Context (US-3.1): default namespace, Pods. */
export function newTab(context: string) {
  tabActions.add(newTabState(context, defaultNamespacesFor(context)))
}

/** `ctx <name>`: switch to a Tab on that Context, or open one (US-6.2). */
export function openContextTab(context: string) {
  const s = useTabs.getState()
  const active = s.tabs.find((t) => t.id === s.activeId)
  if (active?.context === context) return
  const existing = s.tabs.find((t) => t.context === context)
  if (existing) tabActions.activate(existing.id)
  else newTab(context)
}

export function closeTabWithConfirm(id: string) {
  const t = useTabs.getState().tabs.find((x) => x.id === id)
  if (!t) return
  if (t.dock.panes.some((p) => isDockPaneDirty(p.id)) && !window.confirm('This Tab has unsaved edits. Close it anyway?')) return
  tabActions.close(id)
}
