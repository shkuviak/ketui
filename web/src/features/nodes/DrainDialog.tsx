import { useState } from 'react'
import { ArrowDownFromLine } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target, TargetList } from '@/features/dialogs/parts'
import { DEFAULT_DRAIN, executeDrain, type DrainOptions } from '@/features/nodes/drain'
import { Toggle } from '@/features/dialogs/form'

/**
 * Drain one or several Nodes (US-7.9): options like `kubectl drain`, the Protected-Context
 * confirmation, then the progress streams into a dock pane.
 */
export function DrainDialog({ d }: { d: Extract<DialogState, { type: 'drain' }> }) {
  const c = useConfirmation({ targets: d.targets, verb: 'drain' })
  const [o, setO] = useState<DrainOptions>(DEFAULT_DRAIN)
  const [grace, setGrace] = useState('')
  const [timeout, setTimeoutMin] = useState('5')
  const single = d.targets.length === 1
  const g = grace.trim() === '' ? 0 : Number(grace)
  const tm = Number(timeout)
  const valid = Number.isInteger(g) && g >= 0 && Number.isFinite(tm) && tm > 0 && tm <= 60
  const ok = valid && c.satisfied
  const submit = () => {
    if (!ok) return
    ui.dialog(null)
    executeDrain(d.tabId, d.targets, { ...o, gracePeriodSeconds: g, timeoutSeconds: Math.round(tm * 60) }, c.confirmNames)
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <DialogHeader
        icon={<IconBubble tone="warning"><ArrowDownFromLine /></IconBubble>}
        title={single ? `Drain ${d.targets[0].name}?` : `Drain ${d.targets.length} nodes?`}
        subtitle={`Cordons ${single ? 'it' : 'each node'}, then evicts its pods, respecting PodDisruptionBudgets. DaemonSet pods stay.${single ? '' : ' Nodes are drained one at a time.'}`}
      />
      {single ? (
        <Target t={d.targets[0]} p={c.protection} />
      ) : (
        <TargetList targets={d.targets} />
      )}
      <div className="mx-4 mt-2 space-y-0.5">
        <Toggle name="delete-emptydir-data" checked={o.deleteEmptydirData} onChange={(v) => setO({ ...o, deleteEmptydirData: v })} label="Delete emptyDir data" hint="Evict pods that use emptyDir volumes; their data is lost." />
        <Toggle name="force" checked={o.force} onChange={(v) => setO({ ...o, force: v })} label="Force" hint="Also delete pods without a controller. They are not recreated." />
        <div className="flex items-center gap-4 pt-1 text-sm">
          <label className="flex items-center gap-2">
            Grace period
            <Input className="h-7 w-16" inputMode="numeric" placeholder="pod's" value={grace} onChange={(e) => setGrace(e.target.value)} aria-label="Grace period (seconds)" />
            <span className="text-xs text-fg-subtle">s</span>
          </label>
          <label className="flex items-center gap-2">
            Timeout
            <Input className="h-7 w-14" inputMode="numeric" value={timeout} onChange={(e) => setTimeoutMin(e.target.value)} aria-label="Timeout (minutes)" />
            <span className="text-xs text-fg-subtle">min{single ? '' : ' per node'}</span>
          </label>
        </div>
      </div>
      {c.field}
      <DialogFooter hint={c.hint('↵ drains · Esc cancels')}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={!ok} data-autofocus={c.focusSubmit ? true : undefined}>
          Drain
        </Button>
      </DialogFooter>
    </form>
  )
}
