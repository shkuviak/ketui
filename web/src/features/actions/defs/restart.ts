import { RotateCcw } from 'lucide-react'
import { api } from '@/api/client'
import { Capability } from '@/store/capabilities'
import { ui } from '@/store/ui'
import { selFromSummary } from '../navigate'
import { label, splitOrWarn } from '../helpers'
import { mutation, type BulkCopy } from '../mutation'
import type { ActionDef } from '../types'

export const restart: ActionDef = {
  id: 'restart',
  keys: ['r'],
  label: 'Rollout restart',
  mutating: true,
  needs: Capability.RESTART,
  run: ({ tab, target }) => ui.dialog({ type: 'restart', tabId: tab.id, target }),
  bulk: (b) => {
    const split = splitOrWarn(b, Capability.RESTART, 'restart', 'None of the selected resources can be restarted.')
    if (!split) return
    ui.dialog({ type: 'bulk', tabId: b.tab.id, action: 'restart', targets: split.yes.map((s) => ({ sel: selFromSummary(s) })), skipped: split.no })
  },
}

export const restarting = mutation({
  verb: 'Restart',
  done: 'Restarted',
  send: (ref, confirmName) => api().resources.restart({ ref, confirmName }),
  outcome: (_, t) => ({ title: `Restarting ${label(t)}`, description: 'Progress shows in the row status.' }),
})

export const restartingCopy: BulkCopy = {
  noun: 'workload',
  icon: RotateCcw,
  tone: 'warning',
  subtitle: () => 'A rollout restart replaces every pod of each workload.',
  only: 'restartable',
}
