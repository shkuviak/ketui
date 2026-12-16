import { useEffect, useMemo } from 'react'
import type { Kind } from '@/gen/ketui/v1/types_pb'
import { loadKinds, loadNamespaces, useCluster } from './cluster'
import { scopeKinds, scopeNamespaces, scopeOf, type TabScope } from './scope'
import type { Tab } from './tabs'

const NO_TAB: Pick<Tab, 'context' | 'fleet'> = { context: '' }
const EMPTY: Kind[] = []

/** `scopeOf`, stable while the Tab's Contexts don't change. */
export function useTabScope(tab: Pick<Tab, 'context' | 'fleet'> | undefined): TabScope {
  const t = tab ?? NO_TAB
  // The scope's own identity (`TabScope.key`): one definition of "the same Contexts".
  const key = scopeOf(t).key
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => scopeOf(t), [key])
}

/** The kinds a Tab offers (`scopeKinds`), loading every member's. */
export function useScopeKinds(tab: Pick<Tab, 'context' | 'fleet'> | undefined): Kind[] {
  const scope = useTabScope(tab)
  const byContext = useCluster((s) => s.kinds)
  useEffect(() => {
    for (const c of scope.contexts) if (c) void loadKinds(c)
  }, [scope])
  const hasTab = !!tab
  // On the scope, not the Tab object: a selection change must not recompute the list.
  return useMemo(() => (hasTab ? scopeKinds(scope, byContext) : EMPTY), [hasTab, scope, byContext])
}

/** The namespaces a Tab offers (`scopeNamespaces`); `reload` fetches every member's again. */
export function useScopeNamespaces(tab: Pick<Tab, 'context' | 'fleet'> | undefined): string[] | undefined {
  const scope = useTabScope(tab)
  const byContext = useCluster((s) => s.namespaces)
  const hasTab = !!tab
  return useMemo(() => (hasTab ? scopeNamespaces(scope, byContext) : undefined), [hasTab, scope, byContext])
}

/** Fetches every member's namespaces again (a picker opening). */
export function reloadScopeNamespaces(scope: TabScope) {
  for (const c of scope.contexts) if (c) void loadNamespaces(c, true)
}
