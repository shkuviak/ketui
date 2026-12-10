import { Play } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target, TargetList } from '@/features/dialogs/parts'
import { executeRun, previewArgv, shellQuote } from '@/features/commands/run'

/**
 * Confirmation before a custom command (US-7.8): when the command asks for it, or when it mutates
 * in a Protected Context (type the name, or `<label> N` for several resources).
 */
export function RunCommandDialog({ d }: { d: Extract<DialogState, { type: 'run-command' }> }) {
  // Non-mutating commands never need the Protected-Context typing.
  const c = useConfirmation({ targets: d.targets, verb: d.command.label.toLowerCase(), mutating: d.command.mutating })
  const single = d.targets.length === 1
  const ok = c.satisfied
  const submit = () => {
    if (!ok) return
    ui.dialog(null)
    executeRun(d.tabId, d.command, d.targets, c.confirmNames)
  }
  const preview = shellQuote(previewArgv(d.command, d.targets[0]))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <DialogHeader
        icon={<IconBubble tone={d.command.mutating ? 'warning' : undefined}><Play /></IconBubble>}
        title={single ? `${d.command.label} ${d.targets[0].name}?` : `${d.command.label} ${d.targets.length} resources?`}
        subtitle={d.command.description || 'Runs a local program on the Backend’s machine.'}
      />
      {single ? (
        <Target t={d.targets[0]} p={c.protection} />
      ) : (
        <TargetList targets={d.targets} />
      )}
      <div className="mono mx-4 mt-2 rounded-md bg-bg-muted px-2.5 py-1.5 text-xs break-all text-fg-muted" data-testid="run-preview">
        $ {preview}
        {!single && <span className="text-fg-subtle"> (and {d.targets.length - 1} more)</span>}
      </div>
      {c.field}
      <DialogFooter hint={c.hint('↵ runs · Esc cancels')}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok} data-autofocus={c.focusSubmit ? true : undefined}>
          {d.command.label}
        </Button>
      </DialogFooter>
    </form>
  )
}
