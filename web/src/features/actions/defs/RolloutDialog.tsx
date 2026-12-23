import { useEffect, useState } from 'react'
import { History, Loader2 } from 'lucide-react'
import type { RolloutRevision } from '@/gen/ketui/v1/services_pb'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { formatAge, tsToMs } from '@/lib/time'
import { cn } from '@/lib/utils'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target } from '@/features/dialogs/parts'
import { useSubmit } from '@/features/dialogs/useSubmit'
import { refFromSel } from '../navigate'
import { mutate } from '../mutation'
import { previousIndex, rollbackTo } from './rollback'

/** Rollout history of a workload, newest first; ↵ rolls back to the picked revision (US-7.15). */
export function RolloutDialog({ d }: { d: Extract<DialogState, { type: 'rollout' }> }) {
  const [revs, setRevs] = useState<RolloutRevision[] | null>(null)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState(-1)
  useEffect(() => {
    const ac = new AbortController()
    api()
      .resources.rolloutHistory({ ref: refFromSel(d.target) }, { signal: ac.signal })
      .then((res) => {
        setRevs(res.revisions)
        setPicked(previousIndex(res.revisions))
      })
      .catch((e) => !ac.signal.aborted && setError(errorMessage(e)))
    return () => ac.abort()
  }, [d.target])

  const c = useConfirmation({ targets: [d.target], verb: 'roll back' })
  const readOnly = c.protection.readOnly
  const to = revs?.[picked]
  const ok = !!to && !to.current && c.satisfied && !readOnly
  const { busy, submit } = useSubmit(() => (to ? mutate(rollbackTo(to.revision), d.target, c.confirmNames[0]) : Promise.resolve(false)))
  const move = (delta: number) => revs?.length && setPicked((i) => Math.max(0, Math.min(revs.length - 1, (i < 0 ? 0 : i) + delta)))
  const now = Date.now()

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (ok) void submit()
      }}
      onKeyDown={(e) => {
        // ↑↓ pick a revision even from the type-the-name box; j/k only outside it.
        const typing = e.target instanceof HTMLInputElement
        if (e.key === 'ArrowDown' || (!typing && e.key === 'j')) {
          e.preventDefault()
          move(1)
        } else if (e.key === 'ArrowUp' || (!typing && e.key === 'k')) {
          e.preventDefault()
          move(-1)
        } else if (e.key === 'Enter' && !typing && !(e.target instanceof HTMLButtonElement)) {
          e.preventDefault()
          if (ok) void submit()
        }
      }}
    >
      <DialogHeader
        icon={<IconBubble tone="warning"><History /></IconBubble>}
        title={`Rollout history of ${d.target.name}`}
        subtitle={
          readOnly
            ? 'Read-only Context: you can look at the history, not roll back.'
            : 'Pick a revision to roll back to: its pod template is rolled out again, like kubectl rollout undo.'
        }
      />
      <Target t={d.target} p={c.protection} />
      {/* The list takes the focus (unless a name must be typed), so ↑↓ and ↵ work at once. */}
      <div
        className="mx-4 mt-3 max-h-72 overflow-y-auto rounded-md border border-border outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
        role="listbox"
        aria-label="Revisions"
        tabIndex={0}
        aria-activedescendant={to ? `rev-${String(to.revision)}` : undefined}
        data-autofocus={c.needed && !readOnly ? undefined : true}
      >
        {error ? (
          <div className="p-3 text-xs text-error">{error}</div>
        ) : !revs ? (
          <div className="flex items-center gap-2 p-3 text-xs text-fg-muted">
            <Loader2 className="size-3.5 animate-spin" /> Loading revisions…
          </div>
        ) : !revs.length ? (
          <div className="p-3 text-xs text-fg-muted">No revisions recorded.</div>
        ) : (
          revs.map((r, i) => (
            <div
              key={r.name}
              id={`rev-${String(r.revision)}`}
              role="option"
              aria-selected={i === picked}
              onMouseDown={(e) => {
                e.preventDefault()
                setPicked(i)
              }}
              className={cn('flex cursor-default items-start gap-3 border-b border-border px-3 py-1.5 text-xs last:border-b-0', i === picked && 'bg-accent-soft')}
            >
              <span className="w-8 shrink-0 font-medium tabular-nums">#{String(r.revision)}</span>
              <span className="min-w-0 flex-1">
                <span className="mono block truncate" title={r.images.join('\n')}>
                  {r.images.join(', ') || '—'}
                </span>
                {r.changeCause && <span className="block truncate text-fg-muted">{r.changeCause}</span>}
              </span>
              {r.current && <span className="shrink-0 rounded bg-ok/15 px-1.5 text-2xs font-medium text-ok">current</span>}
              <span className="w-10 shrink-0 text-right text-fg-muted tabular-nums">{formatAge(tsToMs(r.created), now)}</span>
            </div>
          ))
        )}
      </div>
      {!readOnly && c.field}
      <DialogFooter
        hint={readOnly ? 'Read-only Context · Esc closes' : c.hint(to?.current ? 'This is the current revision' : '↑↓ pick a revision · ↵ rolls back · Esc cancels')}
      >
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok || busy}>
          {to && !to.current ? `Roll back to #${String(to.revision)}` : 'Roll back'}
        </Button>
      </DialogFooter>
    </form>
  )
}
