import { useState } from 'react'
import { SquareTerminal } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { tabActions } from '@/store/tabs'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target } from '@/features/dialogs/parts'

export function ExecDialog({ d }: { d: Extract<DialogState, { type: 'exec' }> }) {
  const c = useConfirmation({ targets: [d.target], verb: 'exec', autoFocus: !d.chooseFirst })
  const [container, setContainer] = useState(d.containers[0] ?? '')
  const [command, setCommand] = useState('')
  const ok = c.satisfied
  const submit = () => {
    if (!ok) return
    const cmd = command.trim() ? command.trim().split(/\s+/) : undefined
    tabActions.openDock(d.tabId, { type: 'exec', target: d.target, opts: { container, command: cmd, confirm: c.confirmNames[0] || undefined } })
    ui.dialog(null)
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <DialogHeader icon={<IconBubble><SquareTerminal /></IconBubble>} title={`Shell into ${d.target.name}`} subtitle="Default command: bash if present, otherwise sh." />
      <Target t={d.target} p={c.protection} />
      {d.chooseFirst && (
        <div className="mx-4 mt-3 space-y-2.5">
          <div className="flex flex-wrap gap-1.5">
            {d.containers.map((c, i) => (
              <button
                key={c}
                type="button"
                onClick={() => setContainer(c)}
                className={cn('mono flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs', c === container ? 'border-accent bg-accent-soft text-accent' : 'border-border-strong text-fg-muted hover:text-fg')}
              >
                <span className="text-2xs text-fg-subtle">{i + 1}</span>
                {c}
              </button>
            ))}
          </div>
          <Input
            data-autofocus
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            onKeyDown={(e) => {
              if (e.altKey && /^[1-9]$/.test(e.key)) {
                const c = d.containers[Number(e.key) - 1]
                if (c) setContainer(c)
              }
            }}
            placeholder="Command (empty = bash || sh)"
            className="mono"
          />
        </div>
      )}
      {c.field}
      <DialogFooter hint={d.chooseFirst ? 'Alt+1…9 pick container · ↵ open' : '↵ open'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok} data-autofocus={!d.chooseFirst && !c.needed ? true : undefined}>
          Open shell
        </Button>
      </DialogFooter>
    </form>
  )
}
