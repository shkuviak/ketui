import { toast } from 'sonner'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { Capability } from '@/store/capabilities'
import type { SelRef } from '@/store/tabs'
import { ui } from '@/store/ui'
import { refFromSel, selFromSummary } from '../navigate'
import { label, splitBy } from '../helpers'
import type { ActionDef } from '../types'

export const restart: ActionDef = {
  id: 'restart',
  keys: ['r'],
  label: 'Rollout restart',
  mutating: true,
  needs: Capability.RESTART,
  run: ({ tab, target }) => ui.dialog({ type: 'restart', tabId: tab.id, target }),
  bulk: (b) => {
    const { yes, no } = splitBy(b, Capability.RESTART)
    if (!yes.length) {
      toast.warning('Nothing to restart', { description: 'None of the selected resources can be restarted.' })
      return
    }
    ui.dialog({ type: 'bulk', tabId: b.tab.id, action: 'restart', targets: yes.map((s) => ({ sel: selFromSummary(s) })), skipped: no })
  },
}

/** Restarts one workload, once confirmed (RestartDialog). */
export async function doRestart(target: SelRef, confirmName: string) {
  try {
    await api().resources.restart({ ref: refFromSel(target), confirmName })
    toast.success(`Restarting ${label(target)}`, { description: 'Progress shows in the row status.' })
    return true
  } catch (e) {
    toast.error(`Restart ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}
