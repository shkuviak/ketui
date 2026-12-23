import { Trash2 } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { mutate } from '../mutation'
import { deletion } from './delete'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target } from '@/features/dialogs/parts'
import { useSubmit } from '@/features/dialogs/useSubmit'

export function DeleteDialog({ d }: { d: Extract<DialogState, { type: 'delete' }> }) {
  const c = useConfirmation({ targets: [d.target], verb: 'delete' })
  const ok = c.satisfied
  const { busy, submit } = useSubmit(() => mutate(deletion, d.target, c.confirmNames[0]))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (ok) void submit()
      }}
    >
      <DialogHeader
        icon={<IconBubble tone="error"><Trash2 /></IconBubble>}
        title={`Delete ${d.target.kind.kind.toLowerCase()} ${d.target.name}?`}
        subtitle="The resource is deleted with foreground propagation: dependents are removed first."
      />
      <Target t={d.target} p={c.protection} />
      {c.field}
      <DialogFooter hint={c.hint('↵ confirms · Esc cancels')}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={!ok || busy} data-autofocus={c.focusSubmit ? true : undefined}>
          Delete
        </Button>
      </DialogFooter>
    </form>
  )
}
