import { Health, type Problem } from '@/gen/ketui/v1/types_pb'
import { fuzzyScore } from '@/lib/fuzzy'
import { kindKey, sameKind, type KindId } from '@/lib/k8s'
import { tsToMs } from '@/lib/time'
import { tabActions, useTabs, type SelRef, type SortSpec } from '@/store/tabs'
import { selFromSummary } from '@/features/actions/navigate'

/**
 * The Problems view is shown as the Primary Pane content of a Tab, through this pseudo-kind:
 * it lives in the Tab's history and saved state like a kind, so Esc / Backspace go back.
 */
export const PROBLEMS: KindId = { group: 'ketui.dev', kind: 'Problems' }

export function isProblems(k: { group: string; kind: string } | undefined): boolean {
  return sameKind(k, PROBLEMS)
}

export const PROBLEMS_KEY = kindKey(PROBLEMS)

/** Opens the Problems view in a Tab (pushing history); `!` again goes back. */
export function toggleProblems(tabId: string) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab) return
  if (isProblems(tab.primary.kind)) {
    if (!tabActions.back(tabId)) tabActions.focus(tabId, 'primary')
    return
  }
  tabActions.setPrimaryKind(tabId, PROBLEMS, { pushHistory: true })
}

export function openProblems(tabId: string) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab || isProblems(tab.primary.kind)) return
  tabActions.setPrimaryKind(tabId, PROBLEMS, { pushHistory: true })
}

/** Stable row id: one resource can have several event Problems (one per reason). */
export function problemId(p: Problem): string {
  const r = p.summary?.ref
  return `${r?.context}|${r?.uid || `${kindKey(r?.kind)}/${r?.namespace}/${r?.name}`}|${p.reason}`
}

export function problemSel(p: Problem): SelRef | undefined {
  return p.summary?.ref ? selFromSummary(p.summary) : undefined
}

export const DEFAULT_PROBLEM_SORT: SortSpec = { id: 'severity', desc: true }

const sevRank = (h: Health) => (h === Health.ERROR ? 2 : h === Health.WARNING ? 1 : 0)

/** `/` filter: fuzzy on the name, substring on namespace, kind, reason and message. */
export function matchesProblem(p: Problem, filter: string): boolean {
  const q = filter.trim().toLowerCase()
  if (!q) return true
  const r = p.summary?.ref
  if (fuzzyScore(q, r?.name ?? '') >= 0) return true
  const hay = `${r?.namespace ?? ''}/${r?.name ?? ''} ${r?.kind?.kind ?? ''} ${p.reason} ${p.message}`.toLowerCase()
  return q.split(/\s+/).every((w) => hay.includes(w))
}

function cmpStr(a: string, b: string) {
  return a.localeCompare(b, undefined, { numeric: true })
}

/** Filters and sorts. The Backend's order (severity, then most recent) is the tie-break. */
export function problemRows(problems: Problem[], filter: string, sort: SortSpec): Problem[] {
  const rows = problems.filter((p) => matchesProblem(p, filter))
  const idx = new Map(problems.map((p, i) => [p, i]))
  const key = (p: Problem): number | string => {
    const r = p.summary?.ref
    switch (sort.id) {
      case 'severity':
        return sevRank(p.severity)
      case 'kind':
        return r?.kind?.kind ?? ''
      case 'namespace':
        return r?.namespace ?? ''
      case 'name':
        return r?.name ?? ''
      case 'reason':
        return p.reason
      case 'message':
        return p.message
      case 'since':
        return tsToMs(p.since)
      case 'count':
        return p.count
    }
    return 0
  }
  const dir = sort.desc ? -1 : 1
  rows.sort((a, b) => {
    const ka = key(a)
    const kb = key(b)
    const c = typeof ka === 'number' && typeof kb === 'number' ? ka - kb : cmpStr(String(ka), String(kb))
    return c * dir || idx.get(a)! - idx.get(b)!
  })
  return rows
}
