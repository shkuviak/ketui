import { useState } from 'react'
import { Scale } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { mutate } from '../mutation'
import { scaleTo } from './scale'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target } from '@/features/dialogs/parts'
import { useSubmit } from '@/features/dialogs/useSubmit'

export function ScaleDialog({ d }: { d: Extract<DialogState, { type: 'scale' }> }) {
  const c = useConfirmation({ targets: [d.target], verb: 'scale', autoFocus: false })
  const known = d.current !== undefined
  const base = d.current ?? 0
  const [replicas, setReplicas] = useState(known ? String(d.current) : '')
  const n = Number(replicas)
  const valid = replicas.trim() !== '' && Number.isInteger(n) && n >= 0 && n <= 10000
  const ok = valid && c.satisfied
  const { busy, submit } = useSubmit(() => mutate(scaleTo(n), d.target, c.confirmNames[0]))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (ok) void submit()
      }}
    >
      <DialogHeader icon={<IconBubble><Scale /></IconBubble>} title={`Scale ${d.target.name}`} subtitle={known ? `Currently ${d.current} replica${d.current === 1 ? '' : 's'}.` : 'The current replica count is unknown: type the new one.'} />
      <Target t={d.target} p={c.protection} />
      <div className="mx-4 mt-3 flex items-center gap-2">
        <Button type="button" variant="outline" size="icon" className="size-7" onClick={() => setReplicas(String(Math.max(0, (valid ? n : base) - 1)))} aria-label="Decrease">
          −
        </Button>
        <Input
          data-autofocus
          inputMode="numeric"
          value={replicas}
          onChange={(e) => setReplicas(e.target.value.replace(/[^0-9]/g, ''))}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') {
              e.preventDefault()
              setReplicas(String((valid ? n : base) + 1))
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setReplicas(String(Math.max(0, (valid ? n : base) - 1)))
            }
          }}
          className="mono w-24 text-center text-base"
          aria-label="Replicas"
        />
        <Button type="button" variant="outline" size="icon" className="size-7" onClick={() => setReplicas(String((valid ? n : base) + 1))} aria-label="Increase">
          +
        </Button>
        <span className="text-xs text-fg-subtle">replicas {known && valid && n !== base && <span className="text-fg-muted">({n > base ? '+' : ''}{n - base})</span>}</span>
      </div>
      {c.field}
      <DialogFooter hint="↑↓ adjust · ↵ apply">
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok || busy}>
          Scale
        </Button>
      </DialogFooter>
    </form>
  )
}
