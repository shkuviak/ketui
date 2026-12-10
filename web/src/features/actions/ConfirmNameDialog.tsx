import { ShieldAlert } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target } from '@/features/dialogs/parts'

export function ConfirmNameDialog({ d }: { d: Extract<DialogState, { type: 'confirm-name' }> }) {
  const c = useConfirmation({ targets: [d.target], verb: d.verb })
  const ok = c.satisfied
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!ok) return
        const name = c.confirmNames[0]
        ui.dialog(null)
        d.onConfirm(name)
      }}
    >
      <DialogHeader icon={<IconBubble tone="error"><ShieldAlert /></IconBubble>} title={`Confirm ${d.verb}`} subtitle={`${d.target.context} is a Protected Context.`} />
      <Target t={d.target} p={c.protection} />
      {c.field}
      <DialogFooter hint="Type the name, then ↵">
        <Button type="button" variant="ghost" onClick={() => {
            d.onCancel()
            ui.dialog(null)
          }}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok}>
          Confirm {d.verb}
        </Button>
      </DialogFooter>
    </form>
  )
}
