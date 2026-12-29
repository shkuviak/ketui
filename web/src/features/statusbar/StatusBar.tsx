import { ShieldAlert } from 'lucide-react'
import { useTabScope, useScopeKinds } from '@/store/useScope'
import { cn } from '@/lib/utils'
import { knownKinds, useCluster } from '@/store/cluster'
import { usePaneStatus } from '@/store/status'
import { useActiveTab } from '@/store/tabs'
import { shortKind } from '@/lib/k8s'
import { ConnectionState } from '@/gen/ketui/v1/services_pb'
import { actionsFor } from '@/features/actions/actions'
import { commandsFor, useCommands } from '@/store/commands'
import { Kbd } from '@/components/ui/kbd'
import { isMock } from '@/api/client'
import { selectionKey, useMarkedCount } from '@/features/table/selection'
import { ProblemsBadge } from '@/features/problems/ProblemsBadge'
import { PortForwardsBadge } from '@/features/portforward/PortForwardsBadge'
import { SlowTasksBadge } from '@/features/diagnostics/SlowTasksBadge'
import { useProtection } from '@/features/actions/protection'
import { contextTone } from '@/features/contexts/accent'
import { useTabContexts } from '@/features/tabs/useTabContexts'

const statusText: Record<string, { label: string; cls: string; dot: string }> = {
  connecting: { label: 'connecting…', cls: 'text-fg-muted', dot: 'bg-unknown animate-pulse-soft' },
  syncing: { label: 'syncing…', cls: 'text-progressing', dot: 'bg-progressing animate-pulse-soft' },
  synced: { label: 'synced', cls: 'text-fg-muted', dot: 'bg-ok' },
  reconnecting: { label: 'reconnecting…', cls: 'text-warning', dot: 'bg-warning animate-pulse-soft' },
  forbidden: { label: 'forbidden', cls: 'text-warning', dot: 'bg-warning' },
  auth: { label: 'auth error', cls: 'text-error', dot: 'bg-error' },
  notfound: { label: 'not found', cls: 'text-fg-muted', dot: 'bg-unknown' },
  error: { label: 'error', cls: 'text-error', dot: 'bg-error' },
}

function Sep() {
  return <span className="h-3 w-px bg-border-strong/70" />
}

export function StatusBar() {
  const tab = useActiveTab()
  const info = useTabContexts(tab)
  const kinds = useScopeKinds(tab)
  const scope = useTabScope(tab)
  const st = usePaneStatus((s) => (tab ? s[tab.id] : undefined))
  const commands = useCommands((s) => s.commands)
  const marked = useMarkedCount(tab ? selectionKey(tab.id, tab.focus) : '')
  const sel = tab ? (tab.selection[tab.focus] ?? tab.selection.primary) : undefined
  // Re-render when the selected row's Context's kinds (and so its capabilities) arrive.
  useCluster((s) => (sel ? knownKinds(s, sel.context) : undefined))
  // Actions apply in the selected resource's own Context.
  const selReadOnly = useProtection(sel?.context ?? tab?.context ?? '').readOnly
  if (!tab || !info) return <div className="h-6 shrink-0 border-t border-border bg-bg-subtle" />
  const prot = info.protected
  const tone = contextTone(info, 'text-fg')
  let s = statusText[st?.status ?? 'connecting']
  if (info.state === ConnectionState.DEGRADED) s = statusText.reconnecting
  if (info.state === ConnectionState.AUTH_ERROR) s = statusText.auth
  const acts = actionsFor(sel, selReadOnly).filter((a) => a.id !== 'copy-ref' && a.id !== 'shell-choose')
  const runnable = commandsFor(commands, sel?.kind, selReadOnly).length
  return (
    <div
      data-accent={info.accent}
      className={cn(
        'relative flex h-6 shrink-0 items-center gap-2.5 border-t px-3 text-xs text-fg-muted',
        info.accent ? 'border-accent/40 bg-accent-soft' : prot ? 'border-protected/40 bg-protected-soft' : 'border-border bg-bg-subtle',
      )}
    >
      {(prot || info.accent) && <span className={cn('absolute bottom-0 left-0 h-6 w-[3px]', info.accent ? 'bg-accent' : 'bg-protected')} />}
      <span {...tone} className={cn('mono flex items-center gap-1 font-medium', tone.className)} title={scope.title}>
        {prot && <ShieldAlert className="size-3.5 text-protected" />}
        {info.label}
        {info.readOnly && <span className="ml-1 rounded bg-protected/15 px-1 text-2xs text-protected">read-only</span>}
      </span>
      <Sep />
      <span>
        ns: <span className="mono text-fg">{tab.namespaces.length ? tab.namespaces.join(', ') : 'all'}</span>
      </span>
      <Sep />
      <span className={cn('flex items-center gap-1.5', s.cls)} title={st?.message}>
        <span className={cn('size-1.5 rounded-full', s.dot)} />
        {s.label}
      </span>
      {st && (
        <span className="text-fg-subtle tabular-nums">
          {st.shown !== st.total ? `${st.shown.toLocaleString()}/${st.total.toLocaleString()}` : st.total.toLocaleString()} {shortKind(kinds, tab.primary.kind)}
        </span>
      )}
      <ProblemsBadge tab={tab} />
      <PortForwardsBadge tab={tab} />
      <SlowTasksBadge />
      {marked > 0 && (
        <>
          <Sep />
          <span className="shrink-0 rounded bg-accent-soft px-1.5 font-medium text-accent tabular-nums">{marked.toLocaleString()} selected</span>
        </>
      )}
      {sel && (
        <>
          <Sep />
          <span className="mono min-w-0 truncate text-fg">
            {shortKind(kinds, sel.kind)}:{sel.name}
          </span>
        </>
      )}
      <div className="flex-1" />
      <span className="hidden items-center gap-2.5 text-fg-subtle xl:flex">
        {runnable > 0 && (
          <span className="flex items-center gap-1" data-testid="run-hint">
            <span className="mono text-fg-muted">.</span>
            run ({runnable})
          </span>
        )}
        {acts.slice(0, 10).map((a) => (
          <span key={a.id} className="flex items-center gap-1">
            <span className="mono text-fg-muted">{a.keys[0] === 'ctrl+d' ? '^D' : a.keys[0] === 'F' ? '⇧F' : a.keys[0] === 'D' ? '⇧D' : a.keys[0]}</span>
            {a.label.toLowerCase().replace('view ', '').replace('rollout ', '')}
          </span>
        ))}
      </span>
      <Sep />
      {isMock && <span className="rounded bg-accent-soft px-1.5 text-2xs font-medium text-accent">mock</span>}
      <span className="flex items-center gap-1 text-fg-subtle">
        <Kbd>?</Kbd> help
      </span>
      <span className="flex items-center gap-1 text-fg-subtle">
        <Kbd>⌘K</Kbd> cmd
      </span>
    </div>
  )
}
