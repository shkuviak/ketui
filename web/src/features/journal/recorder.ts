import { journal, useInvestigations } from '@/store/investigations'
import { tabContextLabel, useTabs, type Tab } from '@/store/tabs'
import { pageLabel, visitKey, visitOf } from '@/store/visits'

/** "Opened Pods in payments" / "… in all namespaces" (US-19.2). */
export function pageEntryText(tab: Tab): string {
  const v = visitOf(tab)
  return `Opened ${pageLabel(v)} in ${v.namespaces.length ? v.namespaces.join(', ') : 'all namespaces'}`
}

function recordPage(tab: Tab) {
  const v = visitOf(tab)
  journal.record({
    kind: 'page',
    text: pageEntryText(tab),
    ref: { context: tabContextLabel(tab), kind: v.kind, namespace: v.namespaces.join(','), name: '' },
  })
}

/**
 * Records the page the active Tab shows whenever it changes (kind, Namespace Scope, Context), and
 * the page shown when an investigation starts. Filters and row moves are not recorded: pin what
 * matters instead. Returns the unsubscribe function.
 */
export function startJournalRecorder(): () => void {
  let last = ''
  const active = () => {
    const s = useTabs.getState()
    return s.tabs.find((t) => t.id === s.activeId)
  }
  const onTabs = () => {
    if (!useInvestigations.getState().active) return
    const tab = active()
    if (!tab) return
    const key = visitKey(visitOf(tab))
    if (key === last) return
    last = key
    recordPage(tab)
  }
  const u1 = useTabs.subscribe((s, p) => {
    if (s.activeId !== p.activeId || s.tabs !== p.tabs) onTabs()
  })
  const u2 = useInvestigations.subscribe((s, p) => {
    if (s.active && s.active !== p.active) {
      last = ''
      onTabs()
    }
  })
  return () => {
    u1()
    u2()
  }
}
