import { RotateCcw } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { mutate } from '../mutation'
import { restarting } from './restart'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target } from '@/features/dialogs/parts'
import { useSubmit } from '@/features/dialogs/useSubmit'

export function RestartDialog({ d }: { d: Extract<DialogState, { type: 'restart' }> }) {
  const c = useConfirmation({ targets: [d.target], verb: 'restart' })
  const ok = c.satisfied
  const { busy, submit } = useSubmit(() => mutate(restarting, d.target, c.confirmNames[0]))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (ok) void submit()
      }}
    >
      <DialogHeader icon={<IconBubble tone="warning"><RotateCcw /></IconBubble>} title={`Restart ${d.target.name}?`} subtitle="A rollout restart replaces every pod. Progress shows in the row status." />
      <Target t={d.target} p={c.protection} />
      {c.field}
      <DialogFooter hint={c.hint('↵ confirms · Esc cancels')}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok || busy} data-autofocus={c.focusSubmit ? true : undefined}>
          Restart
        </Button>
      </DialogFooter>
    </form>
  )
}
