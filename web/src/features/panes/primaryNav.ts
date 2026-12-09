import { sameKind, type KindId } from '@/lib/k8s'
import { tabActions, useTabs } from '@/store/tabs'

/** Opens a Primary view (Problems, Timeline…) in a Tab, as a step of its back history. */
export function openPrimaryView(tabId: string, kind: KindId) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab || sameKind(tab.primary.kind, kind)) return
  tabActions.setPrimaryKind(tabId, kind, { pushHistory: true })
}

/** Opens a Primary view, or goes back from it when it is shown (its key pressed again). */
export function togglePrimaryView(tabId: string, kind: KindId) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab) return
  if (sameKind(tab.primary.kind, kind)) {
    if (!tabActions.back(tabId)) tabActions.focus(tabId, 'primary')
    return
  }
  tabActions.setPrimaryKind(tabId, kind, { pushHistory: true })
}
