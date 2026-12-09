import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Command } from 'cmdk'
import { ArrowDownFromLine, Ban, Bug, Check, CircleCheck, Loader2, Play, RotateCcw, Scale, ShieldAlert, SquareTerminal, Trash2, ScrollText, X } from 'lucide-react'
import { Dialog, DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { HealthDot } from '@/components/HealthDot'
import { healthName } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { useFeed } from '@/store/feed'
import { tabActions } from '@/store/tabs'
import { ui, useUi, type Dialog as DialogState } from '@/store/ui'
import { doDelete, doRestart, doScale, executeBulk } from '@/features/actions/actions'
import { bulkConfirmationSatisfied, bulkPhrase, confirmationSatisfied, confirmNameFor, useProtection, type Protection } from '@/features/actions/protection'
import type { BulkItemState } from '@/features/actions/bulk'
import { workloadPodsFeed } from '@/features/logs/workloadLogs'
import { IconBubble, NameConfirm, Target } from './parts'
import { PortForwardDialog } from '@/features/portforward/PortForwardDialog'
import { executeRun, previewArgv, shellQuote } from '@/features/commands/run'
import { DEFAULT_DRAIN, executeDrain, type DrainOptions } from '@/features/nodes/drain'
import { DEBUG_IMAGES, lastDebugImage, startDebug } from '@/features/debug/debug'
import { isNode } from '@/lib/k8s'



function useSubmit(fn: () => Promise<boolean> | void) {
  const [busy, setBusy] = useState(false)
  const submit = useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      const r = await fn()
      if (r !== false) ui.dialog(null)
    } finally {
      setBusy(false)
    }
  }, [busy, fn])
  return { busy, submit }
}

function DeleteDialog({ d }: { d: Extract<DialogState, { type: 'delete' }> }) {
  const p = useProtection(d.context)
  const [typed, setTyped] = useState('')
  const ok = confirmationSatisfied(p, d.target.name, typed)
  const { busy, submit } = useSubmit(() => doDelete(d.context, d.target, confirmNameFor(p, typed)))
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
      <Target t={d.target} context={d.context} p={p} />
      <NameConfirm p={p} name={d.target.name} value={typed} onChange={setTyped} autoFocus />
      <DialogFooter hint={p.protected ? 'Type the name, then ↵' : '↵ confirms · Esc cancels'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={!ok || busy} data-autofocus={p.protected ? undefined : true}>
          Delete
        </Button>
      </DialogFooter>
    </form>
  )
}

function ScaleDialog({ d }: { d: Extract<DialogState, { type: 'scale' }> }) {
  const p = useProtection(d.context)
  const [replicas, setReplicas] = useState(String(d.current))
  const [typed, setTyped] = useState('')
  const n = Number(replicas)
  const valid = replicas.trim() !== '' && Number.isInteger(n) && n >= 0 && n <= 10000
  const ok = valid && confirmationSatisfied(p, d.target.name, typed)
  const { busy, submit } = useSubmit(() => doScale(d.context, d.target, n, confirmNameFor(p, typed)))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (ok) void submit()
      }}
    >
      <DialogHeader icon={<IconBubble><Scale /></IconBubble>} title={`Scale ${d.target.name}`} subtitle={`Currently ${d.current} replica${d.current === 1 ? '' : 's'}.`} />
      <Target t={d.target} context={d.context} p={p} />
      <div className="mx-4 mt-3 flex items-center gap-2">
        <Button type="button" variant="outline" size="icon" className="size-7" onClick={() => setReplicas(String(Math.max(0, (valid ? n : d.current) - 1)))} aria-label="Decrease">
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
              setReplicas(String((valid ? n : d.current) + 1))
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setReplicas(String(Math.max(0, (valid ? n : d.current) - 1)))
            }
          }}
          className="mono w-24 text-center text-base"
          aria-label="Replicas"
        />
        <Button type="button" variant="outline" size="icon" className="size-7" onClick={() => setReplicas(String((valid ? n : d.current) + 1))} aria-label="Increase">
          +
        </Button>
        <span className="text-xs text-fg-subtle">replicas {valid && n !== d.current && <span className="text-fg-muted">({n > d.current ? '+' : ''}{n - d.current})</span>}</span>
      </div>
      <NameConfirm p={p} name={d.target.name} value={typed} onChange={setTyped} />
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

function RestartDialog({ d }: { d: Extract<DialogState, { type: 'restart' }> }) {
  const p = useProtection(d.context)
  const [typed, setTyped] = useState('')
  const ok = confirmationSatisfied(p, d.target.name, typed)
  const { busy, submit } = useSubmit(() => doRestart(d.context, d.target, confirmNameFor(p, typed)))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (ok) void submit()
      }}
    >
      <DialogHeader icon={<IconBubble tone="warning"><RotateCcw /></IconBubble>} title={`Restart ${d.target.name}?`} subtitle="A rollout restart replaces every pod. Progress shows in the row status." />
      <Target t={d.target} context={d.context} p={p} />
      <NameConfirm p={p} name={d.target.name} value={typed} onChange={setTyped} autoFocus />
      <DialogFooter hint={p.protected ? 'Type the name, then ↵' : '↵ confirms · Esc cancels'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok || busy} data-autofocus={p.protected ? undefined : true}>
          Restart
        </Button>
      </DialogFooter>
    </form>
  )
}

function ExecDialog({ d }: { d: Extract<DialogState, { type: 'exec' }> }) {
  const p = useProtection(d.context)
  const [container, setContainer] = useState(d.containers[0] ?? '')
  const [command, setCommand] = useState('')
  const [typed, setTyped] = useState('')
  const ok = confirmationSatisfied(p, d.target.name, typed)
  const submit = () => {
    if (!ok) return
    const cmd = command.trim() ? command.trim().split(/\s+/) : undefined
    tabActions.openDock(d.tabId, { type: 'exec', target: d.target, opts: { container, command: cmd, confirm: confirmNameFor(p, typed) || undefined } })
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
      <Target t={d.target} context={d.context} p={p} />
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
      <NameConfirm p={p} name={d.target.name} value={typed} onChange={setTyped} autoFocus={!d.chooseFirst} />
      <DialogFooter hint={d.chooseFirst ? 'Alt+1…9 pick container · ↵ open' : '↵ open'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok} data-autofocus={!d.chooseFirst && !p.protected ? true : undefined}>
          Open shell
        </Button>
      </DialogFooter>
    </form>
  )
}

function LogsPodDialog({ d }: { d: Extract<DialogState, { type: 'logs-pod' }> }) {
  const { key, make } = useMemo(() => workloadPodsFeed(d.context, d.target), [d.context, d.target])
  const feed = useFeed(key, make)
  const version = feed?.state.version
  const pods = useMemo(
    () => [...(feed?.state.items.values() ?? [])].sort((a, b) => (a.ref?.name ?? '').localeCompare(b.ref?.name ?? '')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feed, version],
  )
  const open = (pod?: string) => {
    tabActions.openDock(d.tabId, { type: 'logs', target: d.target, opts: { container: '', pod } })
    ui.dialog(null)
  }
  return (
    <Command loop className="flex flex-col" label="Choose pod">
      <DialogHeader icon={<IconBubble><ScrollText /></IconBubble>} title={`Logs of ${d.target.name}`} subtitle="Pick one pod, or all pods interleaved." />
      <div className="mx-4 mt-1">
        <Command.Input data-autofocus placeholder="Filter pods…" className="h-8 w-full rounded-md border border-border-strong bg-bg px-2 text-sm outline-none focus:border-accent" />
      </div>
      <Command.List className="mx-2 mt-2 max-h-72 overflow-y-auto p-1">
        <Command.Item value="__all" onSelect={() => open(undefined)} className="flex h-8 items-center gap-2 rounded-md px-2 text-sm data-[selected=true]:bg-bg-muted">
          <span className="font-medium">All pods</span>
          <span className="text-xs text-fg-subtle">{pods.length} pods, interleaved</span>
        </Command.Item>
        {pods.map((s) => (
          <Command.Item key={s.ref?.uid} value={s.ref?.name ?? ''} onSelect={() => open(s.ref?.name)} className="flex h-8 items-center gap-2 rounded-md px-2 text-sm data-[selected=true]:bg-bg-muted">
            <HealthDot health={healthName(s.health)} />
            <span className="mono truncate">{s.ref?.name}</span>
            <span className="truncate text-xs text-fg-subtle">{s.status}</span>
          </Command.Item>
        ))}
      </Command.List>
      <DialogFooter hint="↑↓ choose · ↵ open">
        <span />
      </DialogFooter>
    </Command>
  )
}

function ConfirmNameDialog({ d }: { d: Extract<DialogState, { type: 'confirm-name' }> }) {
  const p = useProtection(d.context)
  const [typed, setTyped] = useState('')
  const ok = confirmationSatisfied(p, d.target.name, typed)
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!ok) return
        const name = confirmNameFor(p, typed)
        ui.dialog(null)
        d.onConfirm(name)
      }}
    >
      <DialogHeader icon={<IconBubble tone="error"><ShieldAlert /></IconBubble>} title={`Confirm ${d.verb}`} subtitle={`${d.context} is a Protected Context.`} />
      <Target t={d.target} context={d.context} p={p} />
      <NameConfirm p={p} name={d.target.name} value={typed} onChange={setTyped} autoFocus />
      <DialogFooter hint="Type the name, then ↵">
        <Button type="button" variant="ghost" onClick={() => closeDialog(d)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok}>
          Confirm {d.verb}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** Type-the-phrase input for bulk actions in Protected Contexts (`delete 5`). */
function PhraseConfirm({ p, phrase, value, onChange, disabled }: { p: Protection; phrase: string; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  if (!p.protected) return null
  const ok = value.trim().replace(/\s+/g, ' ') === phrase
  return (
    <div className="mx-4 mt-3 rounded-lg border border-protected/30 bg-protected-soft p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs text-fg">
        <ShieldAlert className="size-3.5 shrink-0 text-protected" />
        <span>
          Protected Context. Type <span className="mono rounded bg-bg px-1 font-semibold select-all">{phrase}</span> to confirm. Each request is then sent with its own resource name.
        </span>
      </div>
      <Input
        data-autofocus
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={phrase}
        className={cn('mono', ok && 'border-ok focus:border-ok focus:ring-ok/20')}
        aria-label="Confirm bulk action"
      />
    </div>
  )
}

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
function BulkDialog({ d }: { d: Extract<DialogState, { type: 'bulk' }> }) {
  const p = useProtection(d.context)
  const copy = BULK_COPY[d.action]
  const n = d.targets.length
  const phrase = bulkPhrase(copy.verb, n)
  const [typed, setTyped] = useState('')
  const currents = d.targets.map((t) => t.replicas ?? 0)
  const same = currents.every((c) => c === currents[0])
  const [replicas, setReplicas] = useState(String(currents[0] ?? 1))
  const r = Number(replicas)
  const validReplicas = d.action !== 'scale' || (replicas.trim() !== '' && Number.isInteger(r) && r >= 0 && r <= 10000)
  const [states, setStates] = useState<Array<{ state: BulkItemState; error?: string }>>(() => d.targets.map(() => ({ state: 'pending' })))
  const [phase, setPhase] = useState<'confirm' | 'running' | 'done'>('confirm')
  const ok = phase === 'confirm' && validReplicas && bulkConfirmationSatisfied(p, copy.verb, n, typed)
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
    const results = await executeBulk(d.context, d.action, d.targets, {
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
          ? `All set to the same replica count. Currently ${currents[0]} each.`
          : `All set to the same replica count. Currently ${[...new Set(currents)].join(', ')}.`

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
          <span className={cn('flex items-center gap-1 normal-case tracking-normal', p.protected ? 'font-medium text-protected' : 'text-fg-subtle')}>
            {p.protected && <ShieldAlert className="size-3.5" />}
            {d.context}
          </span>
        </div>
        <ul className="max-h-56 overflow-y-auto py-1" data-testid="bulk-list">
          {d.targets.map((t, i) => (
            <li key={`${t.sel.namespace}/${t.sel.name}/${t.sel.kind.kind}`} className="flex h-7 items-center gap-2 px-3 text-sm">
              <span className="w-[86px] shrink-0 truncate rounded bg-bg-muted px-1.5 py-px text-center text-2xs font-medium text-fg-muted">{t.sel.kind.kind}</span>
              <span className={cn('mono min-w-0 truncate', states[i].state === 'ok' && d.action === 'delete' && 'text-fg-subtle line-through')}>{t.sel.name}</span>
              {t.sel.namespace && <span className="shrink-0 truncate text-xs text-fg-subtle">{t.sel.namespace}</span>}
              <span className="flex-1" />
              {d.action === 'scale' && (
                <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                  {t.replicas ?? 0}
                  {validReplicas && phase !== 'done' && r !== (t.replicas ?? 0) ? <span className="text-accent"> → {r}</span> : null}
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
            data-autofocus={p.protected ? undefined : true}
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
      <PhraseConfirm p={p} phrase={phrase} value={typed} onChange={setTyped} disabled={phase !== 'confirm'} />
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
      <DialogFooter hint={phase === 'running' ? 'Running, ≤ 4 at a time…' : phase === 'done' ? '↵ closes' : p.protected ? `Type “${phrase}”, then ↵` : '↵ confirms · Esc cancels'}>
        {phase === 'done' ? (
          <Button data-bulk-close type="submit" variant="accent">
            Close
          </Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={() => ui.dialog(null)} disabled={phase === 'running'}>
              Cancel
            </Button>
            <Button type="submit" variant={d.action === 'delete' ? 'destructive' : 'accent'} disabled={!ok} data-autofocus={!p.protected && d.action !== 'scale' ? true : undefined}>
              {phase === 'running' ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {copy.button} {n}
            </Button>
          </>
        )}
      </DialogFooter>
    </form>
  )
}

const NOT_PROTECTED: Protection = { protected: false, readOnly: false }

/**
 * Confirmation before a custom command (US-7.8): when the command asks for it, or when it mutates
 * in a Protected Context (type the name, or `<label> N` for several resources).
 */
function RunCommandDialog({ d }: { d: Extract<DialogState, { type: 'run-command' }> }) {
  const ctxP = useProtection(d.context)
  // Non-mutating commands never need the Protected-Context typing.
  const p = d.command.mutating ? ctxP : NOT_PROTECTED
  const [typed, setTyped] = useState('')
  const single = d.targets.length === 1
  const verb = d.command.label.toLowerCase()
  const ok = single ? confirmationSatisfied(p, d.targets[0].name, typed) : bulkConfirmationSatisfied(p, verb, d.targets.length, typed)
  const submit = () => {
    if (!ok) return
    ui.dialog(null)
    executeRun(d.tabId, d.context, d.command, d.targets, single ? [confirmNameFor(p, typed)] : [])
  }
  const preview = shellQuote(previewArgv(d.command, d.context, d.targets[0]))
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
        <Target t={d.targets[0]} context={d.context} p={p} />
      ) : (
        <ul className="mx-4 mt-1 max-h-40 overflow-y-auto rounded-lg border border-border bg-bg-subtle px-3 py-1.5 text-sm">
          {d.targets.map((t) => (
            <li key={`${t.namespace}/${t.name}`} className="mono truncate py-0.5">
              {t.name}
              {t.namespace && <span className="text-fg-subtle"> · {t.namespace}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="mono mx-4 mt-2 rounded-md bg-bg-muted px-2.5 py-1.5 text-xs break-all text-fg-muted" data-testid="run-preview">
        $ {preview}
        {!single && <span className="text-fg-subtle"> (and {d.targets.length - 1} more)</span>}
      </div>
      {single ? <NameConfirm p={p} name={d.targets[0].name} value={typed} onChange={setTyped} autoFocus /> : <PhraseConfirm p={p} phrase={bulkPhrase(verb, d.targets.length)} value={typed} onChange={setTyped} />}
      <DialogFooter hint={p.protected ? (single ? 'Type the name, then ↵' : 'Type the phrase, then ↵') : '↵ runs · Esc cancels'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok} data-autofocus={p.protected ? undefined : true}>
          {d.command.label}
        </Button>
      </DialogFooter>
    </form>
  )
}

function Toggle({ checked, onChange, label, hint, name }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint: string; name: string }) {
  return (
    <label className="flex cursor-default items-start gap-2 py-1 text-sm">
      <input type="checkbox" name={name} className="mt-0.5 accent-[var(--color-accent)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        <span className="block text-xs text-fg-subtle">{hint}</span>
      </span>
    </label>
  )
}

/**
 * Drain one or several Nodes (US-7.9): options like `kubectl drain`, the Protected-Context
 * confirmation, then the progress streams into a dock pane.
 */
function DrainDialog({ d }: { d: Extract<DialogState, { type: 'drain' }> }) {
  const p = useProtection(d.context)
  const [o, setO] = useState<DrainOptions>(DEFAULT_DRAIN)
  const [grace, setGrace] = useState('')
  const [timeout, setTimeoutMin] = useState('5')
  const [typed, setTyped] = useState('')
  const single = d.targets.length === 1
  const g = grace.trim() === '' ? 0 : Number(grace)
  const tm = Number(timeout)
  const valid = Number.isInteger(g) && g >= 0 && Number.isFinite(tm) && tm > 0 && tm <= 60
  const ok = valid && (single ? confirmationSatisfied(p, d.targets[0].name, typed) : bulkConfirmationSatisfied(p, 'drain', d.targets.length, typed))
  const submit = () => {
    if (!ok) return
    ui.dialog(null)
    executeDrain(d.tabId, d.context, d.targets, { ...o, gracePeriodSeconds: g, timeoutSeconds: Math.round(tm * 60) }, single ? [confirmNameFor(p, typed)] : [])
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
        <Target t={d.targets[0]} context={d.context} p={p} />
      ) : (
        <ul className="mx-4 mt-1 max-h-32 overflow-y-auto rounded-lg border border-border bg-bg-subtle px-3 py-1.5 text-sm">
          {d.targets.map((t) => (
            <li key={t.name} className="mono truncate py-0.5">
              {t.name}
            </li>
          ))}
        </ul>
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
      {single ? <NameConfirm p={p} name={d.targets[0].name} value={typed} onChange={setTyped} autoFocus /> : <PhraseConfirm p={p} phrase={bulkPhrase('drain', d.targets.length)} value={typed} onChange={setTyped} />}
      <DialogFooter hint={p.protected ? (single ? 'Type the name, then ↵' : 'Type the phrase, then ↵') : '↵ drains · Esc cancels'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={!ok} data-autofocus={p.protected ? undefined : true}>
          Drain
        </Button>
      </DialogFooter>
    </form>
  )
}

/**
 * Debug container (US-9.3): an ephemeral container in a Pod, sharing the processes of the
 * chosen container, or a throwaway pod on a Node with the host's namespaces and filesystem.
 * The dialog closes at once; a loading toast shows while the container starts.
 */
function DebugDialog({ d }: { d: Extract<DialogState, { type: 'debug' }> }) {
  const p = useProtection(d.context)
  const node = isNode(d.target.kind)
  const [image, setImage] = useState(lastDebugImage)
  const [targetContainer, setTargetContainer] = useState(d.containers[0] ?? '')
  const [namespace, setNamespace] = useState(d.namespace)
  const [privileged, setPrivileged] = useState(false)
  const [typed, setTyped] = useState('')
  const ok = image.trim() !== '' && (!node || namespace.trim() !== '') && confirmationSatisfied(p, d.target.name, typed)
  const submit = () => {
    if (!ok) return
    ui.dialog(null)
    void startDebug(d.tabId, d.context, d.target, { image, targetContainer, namespace: namespace.trim(), privileged }, confirmNameFor(p, typed))
  }
  const chip = (active: boolean) =>
    cn('mono flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs', active ? 'border-accent bg-accent-soft text-accent' : 'border-border-strong text-fg-muted hover:text-fg')
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <DialogHeader
        icon={<IconBubble><Bug /></IconBubble>}
        title={`Debug ${d.target.name}`}
        subtitle={
          node
            ? "Creates a pod on this Node with the host's processes and network, and its filesystem at /host. The pod is deleted when the session ends."
            : 'Adds an ephemeral container to the pod; the pod is not restarted. Ephemeral containers cannot be removed: it stops when you exit its shell.'
        }
      />
      <Target t={d.target} context={d.context} p={p} />
      <div className="mx-4 mt-3 space-y-2.5 text-sm">
        <label className="block">
          <span className="mb-1 block text-xs text-fg-muted">Image</span>
          <Input data-autofocus={p.protected ? undefined : true} className="mono" value={image} onChange={(e) => setImage(e.target.value)} aria-label="Debug image" />
        </label>
        <div className="flex flex-wrap gap-1.5">
          {DEBUG_IMAGES.map((img) => (
            <button key={img} type="button" onClick={() => setImage(img)} className={chip(img === image.trim())}>
              {img}
            </button>
          ))}
        </div>
        {!node && d.containers.length > 0 && (
          <div>
            <span className="mb-1 block text-xs text-fg-muted">Share processes with</span>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Target container">
              {d.containers.map((c) => (
                <button key={c} type="button" role="radio" aria-checked={c === targetContainer} onClick={() => setTargetContainer(c)} className={chip(c === targetContainer)}>
                  {c}
                </button>
              ))}
              <button type="button" role="radio" aria-checked={targetContainer === ''} onClick={() => setTargetContainer('')} className={chip(targetContainer === '')}>
                none
              </button>
            </div>
          </div>
        )}
        {node && (
          <>
            <label className="flex items-center gap-2">
              Namespace
              <Input className="mono h-7 w-48" value={namespace} onChange={(e) => setNamespace(e.target.value)} aria-label="Debug pod namespace" />
            </label>
            <Toggle name="privileged" checked={privileged} onChange={setPrivileged} label="Privileged" hint="Full access to the host's devices and kernel (like kubectl's sysadmin profile)." />
          </>
        )}
      </div>
      <NameConfirm p={p} name={d.target.name} value={typed} onChange={setTyped} autoFocus />
      <DialogFooter hint={p.protected ? 'Type the name, then ↵' : '↵ starts · Esc cancels'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok}>
          Debug
        </Button>
      </DialogFooter>
    </form>
  )
}

function closeDialog(d: DialogState | null) {
  if (d?.type === 'confirm-name') d.onCancel()
  ui.dialog(null)
}


/** Renders the current action dialog (store/ui `dialog`). */
export function Dialogs() {
  const d = useUi((s) => s.dialog)
  // Re-mount per dialog instance so local state resets.
  const k = !d
    ? 'none'
    : d.type === 'bulk'
      ? `bulk:${d.action}:${d.targets.map((t) => t.sel.uid).join(',')}`
      : d.type === 'run-command'
        ? `run:${d.command.id}:${d.targets.map((t) => t.uid || t.name).join(',')}`
        : d.type === 'drain'
          ? `drain:${d.targets.map((t) => t.name).join(',')}`
          : `${d.type}:${d.target.uid}:${d.target.name}`
  return (
    <Dialog open={!!d} onOpenChange={(o) => !o && closeDialog(d)} scope="overlay:dialog" label={d ? `${d.type} dialog` : 'dialog'} top={d?.type === 'logs-pod'}>
      <div key={k} data-dialog={d?.type}>
        {d?.type === 'delete' && <DeleteDialog d={d} />}
        {d?.type === 'scale' && <ScaleDialog d={d} />}
        {d?.type === 'restart' && <RestartDialog d={d} />}
        {d?.type === 'exec' && <ExecDialog d={d} />}
        {d?.type === 'logs-pod' && <LogsPodDialog d={d} />}
        {d?.type === 'confirm-name' && <ConfirmNameDialog d={d} />}
        {d?.type === 'bulk' && <BulkDialog d={d} />}
        {d?.type === 'port-forward' && <PortForwardDialog d={d} />}
        {d?.type === 'run-command' && <RunCommandDialog d={d} />}
        {d?.type === 'drain' && <DrainDialog d={d} />}
        {d?.type === 'debug' && <DebugDialog d={d} />}
      </div>
    </Dialog>
  )
}

