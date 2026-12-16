import { toast } from 'sonner'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { Capability } from '@/store/capabilities'
import type { SelRef } from '@/store/tabs'
import { ui, type BulkTarget } from '@/store/ui'
import { refFromSel, selFromSummary } from '../navigate'
import { label, splitBy } from '../helpers'
import type { ActionDef } from '../types'

/** Scale a workload, or any kind with a scale subresource. `s` is Shell on pods: no kind has both. */
export const scale: ActionDef = {
  id: 'scale',
  keys: ['s'],
  label: 'Scale',
  mutating: true,
  needs: Capability.SCALE,
  run: ({ tab, target, summary }) => {
    // Unknown (undefined) for kinds without workload details: never pre-filled as 0, which would scale to 0 on ↵.
    const current = summary.detail.case === 'workload' ? summary.detail.value.desired : undefined
    ui.dialog({ type: 'scale', tabId: tab.id, target, current })
  },
  bulk: (b) => {
    const { yes, no } = splitBy(b, Capability.SCALE)
    if (!yes.length) {
      toast.warning('Nothing to scale', { description: 'None of the selected resources can be scaled.' })
      return
    }
    const targets: BulkTarget[] = yes.map((s) => ({ sel: selFromSummary(s), replicas: s.detail.case === 'workload' ? s.detail.value.desired : undefined }))
    ui.dialog({ type: 'bulk', tabId: b.tab.id, action: 'scale', targets, skipped: no })
  },
}

/** Scales one resource, once confirmed (ScaleDialog). */
export async function doScale(target: SelRef, replicas: number, confirmName: string) {
  try {
    await api().resources.scale({ ref: refFromSel(target), replicas, confirmName })
    toast.success(`Scaled ${label(target)} to ${replicas}`)
    return true
  } catch (e) {
    toast.error(`Scale ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}
