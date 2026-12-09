import { create } from 'zustand'
import { kindKey, kindLabel, type KindId } from '@/lib/k8s'
import { fuzzyScore } from '@/lib/fuzzy'
import { isProblems } from '@/features/problems/problems'
import { isPortForwards } from '@/features/portforward/portforward'
import { isTimeline } from '@/features/timeline/timeline'
import { newTabState, sameSel, tabActions, tabContexts, useTabs, type SelRef, type Tab } from './tabs'

/**
 * Page history (US-5.9): every page shown in a Primary Pane, across Tabs, most recent first.
 * A page is a kind in a Context and Namespace Scope; revisiting it moves it to the top and its
 * filter and cursor row are kept up to date, so reopening it lands where the user left it.
 */
export interface Visit {
  context: string
  /** A fleet Tab's members (US-3.5), `context` first. */
  fleet?: string[]
  kind: KindId
  /** The Primary Pane's effective Namespace Scope (empty = all namespaces). */
  namespaces: string[]
  /** `undefined` = the Layout's default filter. */
  filter?: string
  selected?: SelRef
  /** Last time the page was shown (ms). */
  at: number
}

export const MAX_VISITS = 200

interface VisitsState {
  visits: Visit[]
}

export const useVisits = create<VisitsState>(() => ({ visits: [] }))

export function visitKey(v: Pick<Visit, 'context' | 'fleet' | 'kind' | 'namespaces'>): string {
  return `${tabContexts(v).join('+')}|${kindKey(v.kind)}|${[...v.namespaces].sort().join(',')}`
}

/** "Pods", "Problems", "Port-forwards"… */
export function pageLabel(e: { kind: KindId }): string {
  if (isProblems(e.kind)) return 'Problems'
  if (isPortForwards(e.kind)) return 'Port-forwards'
  if (isTimeline(e.kind)) return 'Timeline'
  return kindLabel(e.kind, true)
}

/** The page a Tab's Primary Pane shows now. */
export function visitOf(tab: Tab, at = Date.now()): Visit {
  return {
    context: tab.context,
    ...(tab.fleet ? { fleet: tab.fleet } : {}),
    kind: tab.primary.kind,
    namespaces: tab.overrides.primary?.namespaces ?? tab.namespaces,
    filter: tab.primary.filter,
    selected: tab.selection.primary,
    at,
  }
}


/** Moves `v` to the top (replacing the entry of the same page). Pure, for the recorder and tests. */
export function recordVisit(list: Visit[], v: Visit): Visit[] {
  const key = visitKey(v)
  const top = list[0]
  if (top && visitKey(top) === key) {
    if (top.filter === v.filter && sameSel(top.selected, v.selected)) return list
    return [{ ...v, at: top.at }, ...list.slice(1)]
  }
  return [v, ...list.filter((e) => visitKey(e) !== key)].slice(0, MAX_VISITS)
}

export const visitActions = {
  hydrate(visits: Visit[]) {
    useVisits.setState({ visits: visits.slice(0, MAX_VISITS) })
  },
  record(v: Visit) {
    useVisits.setState((s) => {
      const visits = recordVisit(s.visits, v)
      return visits === s.visits ? s : { visits }
    })
  },
  remove(key: string) {
    useVisits.setState((s) => ({ visits: s.visits.filter((v) => visitKey(v) !== key) }))
  },
  clear() {
    useVisits.setState({ visits: [] })
  },
}

/** Records the active Tab's page whenever it changes. Returns the unsubscribe function. */
export function startVisitRecorder(): () => void {
  const rec = () => {
    const s = useTabs.getState()
    const tab = s.tabs.find((t) => t.id === s.activeId)
    if (tab) visitActions.record(visitOf(tab))
  }
  rec()
  return useTabs.subscribe((s, p) => {
    if (s.activeId !== p.activeId || s.tabs !== p.tabs) rec()
  })
}

/** Search text of a visit: page, Context, namespaces, filter and cursor row. */
function haystacks(v: Visit): string[] {
  const out = [pageLabel(v), v.kind.kind, ...tabContexts(v), v.namespaces.length ? v.namespaces.join(' ') : 'all namespaces']
  if (v.filter) out.push(v.filter)
  if (v.selected) out.push(v.selected.name, `${v.selected.namespace}/${v.selected.name}`)
  return out
}

/**
 * Filters visits by a query: every word must match some field (fuzzy), best total first; an
 * empty query keeps the most-recent-first order.
 */
export function searchVisits(visits: Visit[], query: string): Visit[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return visits
  const scored: Array<{ v: Visit; score: number; i: number }> = []
  visits.forEach((v, i) => {
    const hay = haystacks(v)
    let total = 0
    for (const w of words) {
      const best = Math.max(...hay.map((h) => fuzzyScore(w, h)))
      if (best < 0) return
      total += best
    }
    scored.push({ v, score: total, i })
  })
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).map((s) => s.v)
}

/**
 * Reopens a visited page with its filter and cursor row. Same Contexts: in `tabId`, pushing the
 * current page to its back history. Another Context, or `newTab`: in a new Tab.
 */
export function openVisit(tabId: string, v: Visit, opts: { newTab?: boolean } = {}) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab || opts.newTab || tabContexts(tab).join('+') !== tabContexts(v).join('+')) {
    const t = newTabState(v.context, v.namespaces, v.kind)
    t.fleet = v.fleet
    t.primary.filter = v.filter
    if (v.selected) t.selection = { primary: v.selected }
    tabActions.add(t)
    return
  }
  tabActions.restore(tabId, v)
}
