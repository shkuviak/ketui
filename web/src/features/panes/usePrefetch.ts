import { useEffect } from 'react'
import { api } from '@/api/client'
import { kindKey, toKindRef, type KindId } from '@/lib/k8s'
import { loadKind, useCluster } from '@/store/cluster'
import type { TabScope } from '@/store/scope'
import { usePaneStatus } from '@/store/status'
import { useVisits, type Visit } from '@/store/visits'
import { primaryViewOf } from './primaryViews'

/** Kinds opened before that are worth having ready. */
const MAX_RECENT = 10
/** The Backend shows a prefetched page for 5 minutes: ask again before that. */
const AGAIN_MS = 4 * 60_000

/** The kinds the user may open next in a Context: the ones opened lately there, then the usual ones. */
export function likelyKinds(context: string, visits: readonly Visit[], builtin: readonly KindId[]): KindId[] {
  const out = new Map<string, KindId>()
  for (const v of visits) {
    if (out.size >= MAX_RECENT) break
    if ((v.context === context || v.fleet?.includes(context)) && !primaryViewOf(v.kind) && !out.has(kindKey(v.kind))) out.set(kindKey(v.kind), v.kind)
  }
  for (const k of builtin) if (!out.has(kindKey(k))) out.set(kindKey(k), k)
  return [...out.values()]
}

/** Has the Backend read the first rows of kinds that may be opened next. Best effort. */
export function prefetchKinds(contexts: readonly string[], namespaces: readonly string[], kindsOf: (context: string) => KindId[]) {
  for (const context of contexts) {
    const kinds = kindsOf(context)
    api()
      .resources.prefetch({ context, namespaces: [...namespaces], kinds: kinds.map(toKindRef) })
      .catch(() => {})
  }
}

/**
 * Once the active Tab shows its rows, gets the other kinds ready in the same scope, so that switching
 * to one is instant.
 */
export function usePrefetch(tabId: string, scope: TabScope, namespaces: readonly string[], active: boolean) {
  const loaded = usePaneStatus((s) => s[tabId]?.status === 'synced')
  const builtin = useCluster((s) => s.builtinKinds)
  const namespacesKey = [...namespaces].sort().join(',')
  useEffect(() => {
    if (!active || !loaded || !builtin) return
    const run = () => {
      if (document.visibilityState === 'hidden') return
      const { visits } = useVisits.getState()
      prefetchKinds(scope.contexts, namespaces, (c) => likelyKinds(c, visits, builtin))
      // Their columns too (a built-in kind has them already).
      for (const c of scope.contexts) for (const k of likelyKinds(c, visits, [])) void loadKind(c, scope.fleet ? { group: k.group, kind: k.kind } : k)
    }
    run()
    const t = setInterval(run, AGAIN_MS)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, loaded, builtin, scope, namespacesKey])
}
