import { useState } from 'react'
import { Cable } from 'lucide-react'
import type { ForwardPort } from '@/gen/ketui/v1/portforward_pb'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { confirmationSatisfied, confirmNameFor, useProtection } from '@/features/actions/protection'
import { IconBubble, NameConfirm, Target } from '@/features/dialogs/parts'
import { isLive, startPortForward, suggestLocalPort } from './portforward'
import { portForwardsNow } from './store'

const isTCP = (p: ForwardPort) => !p.protocol || p.protocol === 'TCP'

/** What a port row says it forwards to: "8080" or for a Service "80 → 8080 (http)". */
function portText(p: ForwardPort, service: boolean): string {
  if (!service) return String(p.port)
  const target = p.targetPort ? String(p.targetPort) : p.targetPortName || String(p.port)
  return `${p.port} → ${target}${p.targetPortName && p.targetPort ? ` (${p.targetPortName})` : ''}`
}

/**
 * Port-forward dialog (`Shift+F`): pick a port (the first TCP one is pre-selected), a local
 * port (same number, or +8000 below 1024; 0 = any free port), and Enter starts it.
 */
export function PortForwardDialog({ d }: { d: Extract<DialogState, { type: 'port-forward' }> }) {
  const p = useProtection(d.context)
  const service = d.target.kind.group === '' && d.target.kind.kind === 'Service'
  const ports = d.check.ports
  const firstTCP = Math.max(0, ports.findIndex(isTCP))
  const [idx, setIdx] = useState(ports.length ? firstTCP : -1)
  const [remote, setRemote] = useState('') // when no port is declared
  const chosen = idx >= 0 ? ports[idx] : undefined
  const [used] = useState(() => new Set(portForwardsNow().filter(isLive).map((x) => x.localPort)))
  const initialLocal = chosen ? suggestLocalPort(chosen.port, used) : 0
  const [local, setLocal] = useState(initialLocal ? String(initialLocal) : '')
  const [localEdited, setLocalEdited] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)

  const choose = (i: number) => {
    if (i < 0 || i >= ports.length || !isTCP(ports[i])) return
    setIdx(i)
    if (!localEdited) setLocal(String(suggestLocalPort(ports[i].port, used)))
  }
  const step = (delta: number) => {
    for (let i = idx + delta; i >= 0 && i < ports.length; i += delta) {
      if (isTCP(ports[i])) return choose(i)
    }
  }

  const remoteSpec: { port: number } | { name: string } | null = chosen
    ? { port: chosen.port }
    : /^\d+$/.test(remote.trim())
      ? { port: Number(remote.trim()) }
      : remote.trim()
        ? { name: remote.trim() }
        : null
  const localN = local.trim() === '' ? 0 : Number(local)
  const validLocal = Number.isInteger(localN) && localN >= 0 && localN <= 65535
  const validRemote = !!remoteSpec && (!('port' in remoteSpec) || (remoteSpec.port > 0 && remoteSpec.port <= 65535))
  const ok = validLocal && validRemote && confirmationSatisfied(p, d.target.name, typed) && !busy

  const submit = async () => {
    if (!ok || !remoteSpec) return
    setBusy(true)
    const pf = await startPortForward(d.context, d.target, remoteSpec, localN, confirmNameFor(p, typed))
    setBusy(false)
    if (pf) ui.dialog(null)
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <DialogHeader
        icon={
          <IconBubble>
            <Cable />
          </IconBubble>
        }
        title={`Port-forward to ${d.target.name}`}
        subtitle={
          <>
            Listens on 127.0.0.1 only, TCP.{' '}
            {d.check.pod && d.target.kind.kind !== 'Pod' && (
              <>
                Through pod <span className="mono text-fg">{d.check.pod}</span>, then another ready pod if it goes away.
              </>
            )}
          </>
        }
      />
      <Target t={d.target} context={d.context} p={p} />
      <div className="mx-4 mt-3">
        <div className="mb-1.5 text-2xs font-medium tracking-wide text-fg-subtle uppercase">{service ? 'Service port' : 'Container port'}</div>
        {ports.length ? (
          <div role="radiogroup" aria-label="Remote port" className="flex max-h-48 flex-col gap-1 overflow-y-auto">
            {ports.map((pt, i) => {
              const tcp = isTCP(pt)
              return (
                <button
                  key={`${pt.container}/${pt.port}/${pt.protocol}/${i}`}
                  type="button"
                  role="radio"
                  aria-checked={i === idx}
                  disabled={!tcp}
                  onClick={() => choose(i)}
                  title={tcp ? undefined : 'Only TCP can be forwarded'}
                  className={cn(
                    'flex h-7 shrink-0 items-center gap-2 rounded-md border px-2 text-left text-xs',
                    i === idx ? 'border-accent bg-accent-soft text-accent' : 'border-border-strong text-fg-muted hover:text-fg',
                    !tcp && 'cursor-not-allowed opacity-50',
                  )}
                >
                  <span className="w-3 text-2xs text-fg-subtle">{i < 9 ? i + 1 : ''}</span>
                  <span className="mono font-medium tabular-nums">{portText(pt, service)}</span>
                  {pt.name && <span className="text-fg-subtle">{pt.name}</span>}
                  <span className="flex-1" />
                  {pt.container && <span className="truncate text-2xs text-fg-subtle">{pt.container}</span>}
                  <span className="text-2xs text-fg-subtle">{pt.protocol || 'TCP'}</span>
                </button>
              )
            })}
          </div>
        ) : (
          <Input value={remote} onChange={(e) => setRemote(e.target.value)} placeholder="No port declared: type a port number or name" className="mono" aria-label="Remote port" data-autofocus={p.protected ? undefined : true} />
        )}
      </div>
      <div className="mx-4 mt-3 flex items-center gap-2">
        <label htmlFor="pf-local" className="text-xs text-fg-muted">
          Local port
        </label>
        <Input
          id="pf-local"
          data-autofocus={ports.length && !p.protected ? true : undefined}
          inputMode="numeric"
          value={local}
          onChange={(e) => {
            setLocal(e.target.value.replace(/[^0-9]/g, ''))
            setLocalEdited(true)
          }}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              step(1)
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              step(-1)
            } else if (e.altKey && /^[1-9]$/.test(e.key)) {
              e.preventDefault()
              choose(Number(e.key) - 1)
            }
          }}
          className={cn('mono w-24 text-center', !validLocal && 'border-error')}
          aria-label="Local port"
        />
        <span className="text-xs text-fg-subtle">{localN === 0 ? 'any free port' : `http://127.0.0.1:${localN}`}</span>
      </div>
      <NameConfirm p={p} name={d.target.name} value={typed} onChange={setTyped} autoFocus />
      <DialogFooter hint={ports.length > 1 ? '↑↓ / Alt+1…9 port · 0 = any free port · ↵ start' : '0 = any free port · ↵ start'}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok}>
          Start
        </Button>
      </DialogFooter>
    </form>
  )
}
