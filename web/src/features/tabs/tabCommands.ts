import { isDockPaneDirty } from '@/features/editor/dirty'
import { fleetOf } from '@/store/scope'
import { useCluster } from '@/store/cluster'
import { newTabState, tabActions, useTabs } from '@/store/tabs'

export function defaultNamespacesFor(context: string): string[] {
  const c = useCluster.getState().contexts.find((x) => x.name === context)
  return [c?.defaultNamespace || 'default']
}

/** The default Namespace Scope of a set of Contexts: each one's default namespace. */
export function defaultNamespacesForAll(contexts: readonly string[]): string[] {
  return [...new Set(contexts.flatMap(defaultNamespacesFor))]
}

/** New Tab on a Context (US-3.1), or a fleet Tab on several (US-3.5): default namespaces, Pods. */
export function newTab(context: string | readonly string[]): string {
  const contexts = typeof context === 'string' ? [context] : context
  const t = newTabState(contexts[0], defaultNamespacesForAll(contexts))
  t.fleet = fleetOf(contexts)
  tabActions.add(t)
  return t.id
}

/** Points a Tab at one or several Contexts, with their default namespaces. */
export function setTabContexts(tabId: string, contexts: readonly string[]) {
  tabActions.setContexts(tabId, [...contexts], defaultNamespacesForAll(contexts))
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
