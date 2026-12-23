import { Ban, CircleCheck } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/api/client'
import { Capability } from '@/store/capabilities'
import { findSummaryInFeeds } from '@/store/feed'
import { ui } from '@/store/ui'
import { selFromSummary } from '../navigate'
import { plural, splitOrWarn } from '../helpers'
import { askAndMutate, mutate, mutation, type BulkCopy, type Mutation } from '../mutation'
import type { ActionDef } from '../types'

const ONLY_NODES = 'Only Nodes can be cordoned or drained.'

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
    void askAndMutate(tab.id, target, setCordoned(!cordoned))
  },
  bulk: (b) => {
    const split = splitOrWarn(b, Capability.NODE_MAINTENANCE, 'cordon', ONLY_NODES)
    if (!split) return
    const { yes, no } = split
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
    const split = splitOrWarn(b, Capability.NODE_MAINTENANCE, 'drain', ONLY_NODES)
    if (!split) return
    const { yes, no } = split
    if (no.length) toast(`Skipped ${plural(no.length, 'resource')} that aren't Nodes`)
    ui.dialog({ type: 'drain', tabId: b.tab.id, targets: yes.map(selFromSummary) })
  },
}

/**
 * Cordon / uncordon (US-7.9). One Node needs no dialog: it's undone with the same key, and the toast
 * offers Undo, which reuses the name typed in a Protected Context.
 */
export const setCordoned = (cordoned: boolean): Mutation =>
  mutation({
    verb: cordoned ? 'Cordon' : 'Uncordon',
    done: cordoned ? 'Cordoned' : 'Uncordoned',
    name: (t) => t.name,
    send: (ref, confirmName) => api().nodes.cordon({ ref, unschedulable: cordoned, confirmName }),
    outcome: (res, target, confirmName) => ({
      description: !res.changed ? `It already was ${cordoned ? 'unschedulable' : 'schedulable'}.` : cordoned ? 'No new pods are scheduled on it.' : 'Pods can be scheduled on it again.',
      action: res.changed ? { label: 'Undo', onClick: () => void mutate(setCordoned(!cordoned), target, confirmName) } : undefined,
    }),
  })

export const cordonCopy: BulkCopy = {
  noun: 'node',
  icon: Ban,
  tone: 'warning',
  subtitle: () => 'No new pods are scheduled on them. Running pods stay (drain them with Shift+D).',
  only: 'Nodes',
}
export const uncordonCopy: BulkCopy = { noun: 'node', icon: CircleCheck, subtitle: () => 'Pods can be scheduled on them again.', only: 'Nodes' }
