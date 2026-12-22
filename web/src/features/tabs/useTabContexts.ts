import { useMemo } from 'react'
import { scopeOf } from '@/store/scope'
import { ConnectionState, type ContextInfo } from '@/gen/ketui/v1/services_pb'
import { useCluster } from '@/store/cluster'
import type { Tab } from '@/store/tabs'
import { commonAccent, type Accent } from '@/features/contexts/accent'

/** What the chrome (tab bar, status bar, banners) shows about a Tab's Context(s). */
export interface TabContextsInfo {
  /** `prod-eu`, or `prod-eu +2` for a fleet Tab. */
  label: string
  contexts: readonly string[]
  /** Any member is Protected. */
  protected: boolean
  /** Every member is read-only. */
  readOnly: boolean
  /** The accent colour, when every member has the same one. */
  accent: Accent | undefined
  /** The worst member connection state (auth error, then unreachable, then connecting). */
  state: ConnectionState | undefined
  /** Members in that worst state with their errors, for banners. */
  troubled: ContextInfo[]
}

const RANK: Partial<Record<ConnectionState, number>> = {
  [ConnectionState.AUTH_ERROR]: 3,
  [ConnectionState.DEGRADED]: 2,
  [ConnectionState.CONNECTING]: 1,
}

export function tabContextsInfo(tab: Pick<Tab, 'context' | 'fleet'>, all: readonly ContextInfo[]): TabContextsInfo {
  const scope = scopeOf(tab)
  const contexts = scope.contexts
  const infos = contexts.map((n) => all.find((c) => c.name === n)).filter((c): c is ContextInfo => !!c)
  const worst = Math.max(0, ...infos.map((c) => RANK[c.state] ?? 0))
  const troubled = worst ? infos.filter((c) => (RANK[c.state] ?? 0) === worst) : []
  return {
    label: scope.label,
    contexts,
    protected: infos.some((c) => c.protected),
    readOnly: infos.length > 0 && infos.length === contexts.length && infos.every((c) => c.readOnly),
    accent: commonAccent(infos),
    state: troubled[0]?.state ?? infos[0]?.state,
    troubled,
  }
}

export function useTabContexts(tab: Pick<Tab, 'context' | 'fleet'> | undefined): TabContextsInfo | undefined {
  const all = useCluster((s) => s.contexts)
  const context = tab?.context
  const fleet = tab?.fleet
  return useMemo(() => (context ? tabContextsInfo({ context, fleet }, all) : undefined), [context, fleet, all])
}
