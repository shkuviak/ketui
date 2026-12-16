import { useEffect, useMemo, useRef, useState } from 'react'
import { Ban, Check, CircleCheck, Loader2, RotateCcw, Scale, Trash2, X } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { ui, useUi, type Dialog as DialogState } from '@/store/ui'
import { executeBulk } from './bulkMutations'
import { useConfirmation } from '@/features/actions/confirmation'
import type { BulkItemState } from '@/features/actions/bulk'
import { ContextLabel, ContextsSummary, IconBubble } from '@/features/dialogs/parts'

function ItemState({ state, error }: { state: BulkItemState; error?: string }) {
  if (state === 'running') return <Loader2 className="size-3.5 shrink-0 animate-spin text-progressing" aria-label="running" />
  if (state === 'ok') return <Check className="size-3.5 shrink-0 text-ok" aria-label="done" />
  if (state === 'failed')
    return (
      <span className="flex min-w-0 items-center gap-1 text-xs text-error" title={error}>
        <X className="size-3.5 shrink-0" aria-label="failed" />
        <span className="max-w-[26ch] truncate">{error}</span>
      </span>
    )
  return null
}

const BULK_COPY = {
  delete: { verb: 'delete', button: 'Delete', tone: 'error' as const, icon: <Trash2 />, noun: 'resource' },
  restart: { verb: 'restart', button: 'Restart', tone: 'warning' as const, icon: <RotateCcw />, noun: 'workload' },
  scale: { verb: 'scale', button: 'Scale', tone: undefined, icon: <Scale />, noun: 'workload' },
  cordon: { verb: 'cordon', button: 'Cordon', tone: 'warning' as const, icon: <Ban />, noun: 'node' },
  uncordon: { verb: 'uncordon', button: 'Uncordon', tone: undefined, icon: <CircleCheck />, noun: 'node' },
}

/** One dialog for a bulk delete / restart / scale (user-specs §7.6): list, confirmation, per-item progress. */
export function BulkDialog({ d }: { d: Extract<DialogState, { type: 'bulk' }> }) {
  const sels = useMemo(() => d.targets.map((t) => t.sel), [d.targets])
  const copy = BULK_COPY[d.action]
  const n = d.targets.length
  // Unknown counts (custom resources) are never pre-filled: ↵ must not scale them to 0.
  const currents = d.targets.map((t) => t.replicas)
  const same = currents.every((c) => c === currents[0])
  const [replicas, setReplicas] = useState(same && currents[0] !== undefined ? String(currents[0]) : '')
  const r = Number(replicas)
  const validReplicas = d.action !== 'scale' || (replicas.trim() !== '' && Number.isInteger(r) && r >= 0 && r <= 10000)
  const [states, setStates] = useState<Array<{ state: BulkItemState; error?: string }>>(() => d.targets.map(() => ({ state: 'pending' })))
  const [phase, setPhase] = useState<'confirm' | 'running' | 'done'>('confirm')
  const c = useConfirmation({ targets: sels, verb: copy.verb, mode: 'phrase', disabled: phase !== 'confirm' })
  const ok = phase === 'confirm' && validReplicas && c.satisfied
  const multi = c.protection.contexts.length > 1
  const formRef = useRef<HTMLFormElement>(null)
  useEffect(() => {
    // The confirm button / inputs are disabled while running: hand focus to Close so ↵ / Esc work.
    if (phase === 'done') formRef.current?.querySelector<HTMLElement>('[data-bulk-close]')?.focus()
  }, [phase])
  const finished = states.filter((s) => s.state === 'ok' || s.state === 'failed').length
  const failed = states.filter((s) => s.state === 'failed').length

  const start = async () => {
    if (!ok) return
    setPhase('running')
    const results = await executeBulk(d.action, d.targets, {
      replicas: r,
      skipped: d.skipped.length,
      onItem: (i, state, error) => setStates((prev) => prev.map((s, j) => (j === i ? { state, error } : s))),
    })
    setPhase('done')
    // All good: nothing left to look at. Failures keep the dialog open with the result per item.
    if (results.every((x) => x.ok) && useUi.getState().dialog === d) ui.dialog(null)
  }

  const kinds = [...new Set(d.targets.map((t) => t.sel.kind.kind.toLowerCase()))]
  const what = kinds.length === 1 ? `${n} ${kinds[0]}${n === 1 ? '' : 's'}` : `${n} ${copy.noun}s`
  const title = d.action === 'scale' ? `Scale ${what}` : `${copy.button} ${what}?`
  const subtitle =
    d.action === 'delete'
      ? 'Each is deleted with foreground propagation: dependents are removed first.'
      : d.action === 'restart'
        ? 'A rollout restart replaces every pod of each workload.'
        : d.action === 'cordon'
          ? 'No new pods are scheduled on them. Running pods stay (drain them with Shift+D).'
          : d.action === 'uncordon'
            ? 'Pods can be scheduled on them again.'
            : same
          ? `All set to the same replica count. Currently ${currents[0] ?? 'unknown'} each.`
          : `All set to the same replica count. Currently ${[...new Set(currents.map((c) => c ?? '?'))].join(', ')}.`

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault()
        if (phase === 'done') ui.dialog(null)
        else void start()
      }}
    >
      <DialogHeader icon={<IconBubble tone={copy.tone}>{copy.icon}</IconBubble>} title={title} subtitle={subtitle} />
      {d.skipped.length > 0 && (
        <div className="mx-4 mb-1 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs text-warning" title={d.skipped.map((s) => `${s.kind.kind.toLowerCase()}/${s.name}`).join('\n')}>
          Skipping {d.skipped.length} selected resource{d.skipped.length === 1 ? '' : 's'} that can’t be {d.action === 'restart' ? 'restarted' : d.action === 'scale' ? 'scaled' : `${d.action}ed`} ({[...new Set(d.skipped.map((s) => s.kind.kind))].join(', ')}).
        </div>
      )}
      <div className="mx-4 mt-1 overflow-hidden rounded-lg border border-border">
        <div className="flex items-center gap-2 border-b border-border bg-bg-subtle px-3 py-1.5 text-2xs font-medium tracking-wide text-fg-subtle uppercase">
          <span>{n} selected</span>
          <span className="flex-1" />
          <ContextsSummary targets={sels} />
        </div>
        <ul className="max-h-56 overflow-y-auto py-1" data-testid="bulk-list">
          {d.targets.map((t, i) => (
            <li key={`${t.sel.context}/${t.sel.namespace}/${t.sel.name}/${t.sel.kind.kind}`} className="flex h-7 items-center gap-2 px-3 text-sm">
              {multi && <ContextLabel context={t.sel.context} />}
              <span className="w-[86px] shrink-0 truncate rounded bg-bg-muted px-1.5 py-px text-center text-2xs font-medium text-fg-muted">{t.sel.kind.kind}</span>
              <span className={cn('mono min-w-0 truncate', states[i].state === 'ok' && d.action === 'delete' && 'text-fg-subtle line-through')}>{t.sel.name}</span>
              {t.sel.namespace && <span className="shrink-0 truncate text-xs text-fg-subtle">{t.sel.namespace}</span>}
              <span className="flex-1" />
              {d.action === 'scale' && (
                <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                  {t.replicas ?? '?'}
                  {validReplicas && phase !== 'done' && r !== t.replicas ? <span className="text-accent"> → {r}</span> : null}
                </span>
              )}
              <ItemState state={states[i].state} error={states[i].error} />
            </li>
          ))}
        </ul>
      </div>
      {d.action === 'scale' && (
        <div className="mx-4 mt-3 flex items-center gap-2">
          <Button type="button" variant="outline" size="icon" className="size-7" disabled={phase !== 'confirm'} onClick={() => setReplicas(String(Math.max(0, (validReplicas ? r : 1) - 1)))} aria-label="Decrease">
            −
          </Button>
          <Input
            data-autofocus={c.focusSubmit ? true : undefined}
            inputMode="numeric"
            value={replicas}
            disabled={phase !== 'confirm'}
            onChange={(e) => setReplicas(e.target.value.replace(/[^0-9]/g, ''))}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setReplicas(String((validReplicas ? r : 0) + 1))
              } else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setReplicas(String(Math.max(0, (validReplicas ? r : 1) - 1)))
              }
            }}
            className="mono w-24 text-center text-base"
            aria-label="Replicas"
          />
          <Button type="button" variant="outline" size="icon" className="size-7" disabled={phase !== 'confirm'} onClick={() => setReplicas(String((validReplicas ? r : 0) + 1))} aria-label="Increase">
            +
          </Button>
          <span className="text-xs text-fg-subtle">replicas each</span>
        </div>
      )}
      {c.field}
      {phase !== 'confirm' && (
        <div className="mx-4 mt-3 flex items-center gap-2 text-xs text-fg-muted" aria-live="polite">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-bg-muted">
            <div className={cn('h-full rounded-full transition-[width] duration-200', failed ? 'bg-warning' : 'bg-accent')} style={{ width: `${(finished / n) * 100}%` }} />
          </div>
          <span className="tabular-nums">
            {finished}/{n}
            {failed > 0 && <span className="text-error"> · {failed} failed</span>}
          </span>
        </div>
      )}
      <DialogFooter hint={phase === 'running' ? 'Running, ≤ 4 at a time…' : phase === 'done' ? '↵ closes' : c.hint('↵ confirms · Esc cancels')}>
        {phase === 'done' ? (
          <Button data-bulk-close type="submit" variant="accent">
            Close
          </Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={() => ui.dialog(null)} disabled={phase === 'running'}>
              Cancel
            </Button>
            <Button type="submit" variant={d.action === 'delete' ? 'destructive' : 'accent'} disabled={!ok} data-autofocus={c.focusSubmit && d.action !== 'scale' ? true : undefined}>
              {phase === 'running' ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {copy.button} {n}
            </Button>
          </>
        )}
      </DialogFooter>
    </form>
  )
}
