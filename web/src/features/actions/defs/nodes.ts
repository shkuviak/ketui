import { toast } from 'sonner'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { Capability } from '@/store/capabilities'
import { findSummaryInFeeds } from '@/store/feed'
import type { SelRef } from '@/store/tabs'
import { ui } from '@/store/ui'
import { refFromSel, selFromSummary } from '../navigate'
import { askConfirmName } from '../protection'
import { plural, splitBy } from '../helpers'
import type { ActionDef } from '../types'

/** Nodes (user-specs §7.9): `u` cordons a schedulable Node and uncordons a cordoned one. */
export const cordon: ActionDef = {
  id: 'cordon',
  keys: ['u'],
  label: 'Cordon / uncordon',
  mutating: true,
  needs: Capability.NODE_MAINTENANCE,
  run: ({ tab, target, summary }) => {
    // Toggles read the live state: the row may not have re-rendered since the last toggle.
    const live = findSummaryInFeeds(target) ?? summary
    const cordoned = live.detail.case === 'node' && live.detail.value.unschedulable
    void requestCordon(tab.id, target, !cordoned)
  },
  bulk: (b) => {
    const { yes, no } = splitBy(b, Capability.NODE_MAINTENANCE)
    if (!yes.length) {
      toast.warning('Nothing to cordon', { description: 'Only Nodes can be cordoned or drained.' })
      return
    }
    // Cordon them all, unless they all are cordoned already: then uncordon them.
    const allCordoned = yes.every((s) => s.detail.case === 'node' && s.detail.value.unschedulable)
    ui.dialog({ type: 'bulk', tabId: b.tab.id, action: allCordoned ? 'uncordon' : 'cordon', targets: yes.map((s) => ({ sel: selFromSummary(s) })), skipped: no })
  },
}

export const drain: ActionDef = {
  id: 'drain',
  keys: ['D'],
  label: 'Drain',
  mutating: true,
  needs: Capability.NODE_MAINTENANCE,
  run: ({ tab, target }) => ui.dialog({ type: 'drain', tabId: tab.id, targets: [target] }),
  bulk: (b) => {
    const { yes, no } = splitBy(b, Capability.NODE_MAINTENANCE)
    if (!yes.length) {
      toast.warning('Nothing to drain', { description: 'Only Nodes can be cordoned or drained.' })
      return
    }
    if (no.length) toast(`Skipped ${plural(no.length, 'resource')} that aren't Nodes`)
    ui.dialog({ type: 'drain', tabId: b.tab.id, targets: yes.map(selFromSummary) })
  },
}

/**
 * Cordon / uncordon one Node (US-7.9): no dialog (it's undone with the same key), except the
 * type-the-name confirmation in a Protected Context. The toast offers Undo.
 */
export async function requestCordon(tabId: string, target: SelRef, cordon: boolean) {
  const verb = cordon ? 'cordon' : 'uncordon'
  const confirmName = await askConfirmName(tabId, target, verb)
  if (confirmName === null) return
  await doCordon(target, cordon, confirmName)
}

export async function doCordon(target: SelRef, cordon: boolean, confirmName: string) {
  try {
    const res = await api().nodes.cordon({ ref: refFromSel(target), unschedulable: cordon, confirmName })
    const what = `${cordon ? 'Cordoned' : 'Uncordoned'} ${target.name}`
    const description = !res.changed ? `It already was ${cordon ? 'unschedulable' : 'schedulable'}.` : cordon ? 'No new pods are scheduled on it.' : 'Pods can be scheduled on it again.'
    // Undo needs no new confirmation in a Protected Context: it reuses the name just typed.
    toast.success(what, { description, action: res.changed ? { label: 'Undo', onClick: () => void doCordon(target, !cordon, confirmName) } : undefined })
    return true
  } catch (e) {
    toast.error(`${cordon ? 'Cordon' : 'Uncordon'} ${target.name} failed`, { description: errorMessage(e) })
    return false
  }
}
