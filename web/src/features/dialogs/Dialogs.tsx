import { useCallback, useMemo, useState } from 'react'
import { create } from '@bufbuild/protobuf'
import { Command } from 'cmdk'
import { RotateCcw, Scale, ShieldAlert, SquareTerminal, Trash2, ScrollText } from 'lucide-react'
import { WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import { Dialog, DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { HealthDot } from '@/components/HealthDot'
import { healthName, kindKey } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { feedKey, useFeed } from '@/store/feed'
import { tabActions, type SelRef } from '@/store/tabs'
import { ui, useUi, type Dialog as DialogState } from '@/store/ui'
import { doDelete, doRestart, doScale } from '@/features/actions/actions'
import { confirmationSatisfied, confirmNameFor, useProtection, type Protection } from '@/features/actions/protection'
import { refFromSel } from '@/features/actions/navigate'

function Target({ t, context, p }: { t: SelRef; context: string; p: Protection }) {
  return (
    <div className="mx-4 mt-1 flex items-center gap-2 rounded-lg border border-border bg-bg-subtle px-3 py-2 text-sm">
      <span className="rounded bg-bg-muted px-1.5 py-px text-2xs font-medium text-fg-muted">{t.kind.kind}</span>
      <span className="mono min-w-0 truncate font-medium">{t.name}</span>
      {t.namespace && <span className="truncate text-xs text-fg-subtle">in {t.namespace}</span>}
      <span className="flex-1" />
      <span className={cn('flex shrink-0 items-center gap-1 text-xs', p.protected ? 'font-medium text-protected' : 'text-fg-subtle')}>
        {p.protected && <ShieldAlert className="size-3.5" />}
        {context}
      </span>
    </div>
  )
}

/** Type-the-name input shown in Protected Contexts (US-12.2). */
function NameConfirm({ p, name, value, onChange, autoFocus }: { p: Protection; name: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  if (!p.protected) return null
  const ok = value === name
  return (
    <div className="mx-4 mt-3 rounded-lg border border-protected/30 bg-protected-soft p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs text-fg">
        <ShieldAlert className="size-3.5 text-protected" />
        Protected Context. Type <span className="mono rounded bg-bg px-1 font-semibold select-all">{name}</span> to confirm.
      </div>
      <Input
        data-autofocus={autoFocus ? true : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={name}
        className={cn('mono', ok && 'border-ok focus:border-ok focus:ring-ok/20')}
        aria-label="Confirm resource name"
      />
    </div>
  )
}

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
  const key = feedKey({ context: d.context, namespaces: [], selector: { related: { from: d.target.uid, kind: kindKey(d.target.kind), relation: 'pods' } } })
  const make = useCallback(
    () => create(WatchRequestSchema, { context: d.context, namespaces: [], selector: { case: 'related', value: { from: refFromSel(d.context, d.target), relation: 'pods' } } }),
    [d.context, d.target],
  )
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

function closeDialog(d: DialogState | null) {
  if (d?.type === 'confirm-name') d.onCancel()
  ui.dialog(null)
}

function IconBubble({ children, tone }: { children: React.ReactNode; tone?: 'error' | 'warning' }) {
  return (
    <span
      className={cn(
        'flex size-7 items-center justify-center rounded-lg bg-accent-soft text-accent [&_svg]:size-3.5',
        tone === 'error' && 'bg-error/10 text-error',
        tone === 'warning' && 'bg-warning/12 text-warning',
      )}
    >
      {children}
    </span>
  )
}

/** Renders the current action dialog (store/ui `dialog`). */
export function Dialogs() {
  const d = useUi((s) => s.dialog)
  // Re-mount per dialog instance so local state resets.
  const k = d ? `${d.type}:${d.target.uid}:${d.target.name}` : 'none'
  return (
    <Dialog open={!!d} onOpenChange={(o) => !o && closeDialog(d)} scope="overlay:dialog" label={d ? `${d.type} dialog` : 'dialog'} top={d?.type === 'logs-pod'}>
      <div key={k} data-dialog={d?.type}>
        {d?.type === 'delete' && <DeleteDialog d={d} />}
        {d?.type === 'scale' && <ScaleDialog d={d} />}
        {d?.type === 'restart' && <RestartDialog d={d} />}
        {d?.type === 'exec' && <ExecDialog d={d} />}
        {d?.type === 'logs-pod' && <LogsPodDialog d={d} />}
        {d?.type === 'confirm-name' && <ConfirmNameDialog d={d} />}
      </div>
    </Dialog>
  )
}

