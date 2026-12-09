import type { Summary } from '@/gen/ketui/v1/types_pb'
import { makeRef, sameKind, toKindId } from '@/lib/k8s'
import type { ResourceRef } from '@/gen/ketui/v1/types_pb'
import { tabActions, useTabs, type SelRef } from '@/store/tabs'

export function selFromSummary(s: Summary): SelRef {
  return {
    context: s.ref?.context ?? '',
    uid: s.ref?.uid ?? '',
    name: s.ref?.name ?? '',
    namespace: s.ref?.namespace ?? '',
    kind: toKindId(s.ref?.kind ?? { group: '', version: '', kind: '' }),
  }
}

export function selFromRef(r: ResourceRef): SelRef {
  return { context: r.context, uid: r.uid, name: r.name, namespace: r.namespace, kind: toKindId(r.kind ?? { group: '', version: '', kind: '' }) }
}

export function refFromSel(s: SelRef): ResourceRef {
  return makeRef(s.context, s.kind, s.namespace, s.name, s.uid)
}

/**
 * Selects a resource in a Tab so the Linked Panes follow (Graph Pane, Command
 * Bar resource hits). Same kind as the Primary Pane: just select it;
 * otherwise switch the Primary Pane (with history, so Esc goes back).
 */
export function selectInTab(tabId: string, sel: SelRef) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab) return
  if (sameKind(tab.primary.kind, sel.kind)) {
    tabActions.select(tabId, 'primary', sel)
    // Keep it visible even when it's outside the Namespace Scope.
    if (sel.namespace && tab.namespaces.length && !tab.namespaces.includes(sel.namespace)) {
      const cur = tab.overrides.primary?.namespaces ?? tab.namespaces
      if (!cur.includes(sel.namespace)) tabActions.setOverride(tabId, 'primary', [...cur, sel.namespace])
    }
    tabActions.focus(tabId, 'primary')
    return
  }
  tabActions.drillIn(tabId, sel)
}
