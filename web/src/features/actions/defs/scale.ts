import { Scale } from 'lucide-react'
import { api } from '@/api/client'
import { Capability } from '@/store/capabilities'
import { ui, type BulkTarget } from '@/store/ui'
import { selFromSummary } from '../navigate'
import { plural, splitOrWarn } from '../helpers'
import { mutation, type BulkCopy } from '../mutation'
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
    const split = splitOrWarn(b, Capability.SCALE, 'scale', 'None of the selected resources can be scaled.')
    if (!split) return
    const targets: BulkTarget[] = split.yes.map((s) => ({ sel: selFromSummary(s), replicas: s.detail.case === 'workload' ? s.detail.value.desired : undefined }))
    ui.dialog({ type: 'bulk', tabId: b.tab.id, action: 'scale', targets, skipped: split.no })
  },
}

export const scaleTo = (replicas: number) =>
  mutation({
    verb: 'Scale',
    done: 'Scaled',
    suffix: ` to ${plural(replicas, 'replica')}`,
    send: (ref, confirmName) => api().resources.scale({ ref, replicas, confirmName }),
  })

export const scalingCopy: BulkCopy = {
  noun: 'workload',
  icon: Scale,
  subtitle: (targets) => {
    const currents = [...new Set(targets.map((t) => t.replicas))]
    return `All set to the same replica count. Currently ${currents.length === 1 ? `${currents[0] ?? 'unknown'} each` : currents.map((c) => c ?? '?').join(', ')}.`
  },
  only: 'scalable',
}
