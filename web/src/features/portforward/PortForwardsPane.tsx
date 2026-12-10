import { useEffect, useMemo, useRef, useState } from 'react'
import { useTabScope } from '@/store/useScope'
import { scopeOf } from '@/store/scope'
import { Cable } from 'lucide-react'
import { PortForward_State, type PortForward } from '@/gen/ketui/v1/portforward_pb'
import { LEVEL, useKeys, useScope, type BindingSpec } from '@/keys/keys'
import { HealthDot } from '@/components/HealthDot'
import type { HealthName } from '@/lib/k8s'
import { clamp, cn } from '@/lib/utils'
import { formatAge, tsToMs } from '@/lib/time'
import { setPaneStatus } from '@/store/status'
import { tabActions, type Tab } from '@/store/tabs'
import { dispatchSelection, selectionKey, useMarked } from '@/features/table/selection'
import { selFromRef, selectInTab } from '@/features/actions/navigate'
import { EmptyState, SkeletonRows } from '@/features/panes/ResourcePane'
import { PaneHeader } from '@/features/panes/PaneHeader'
import { KindBadge } from '@/features/problems/ProblemsTable'
import { useTabs } from '@/store/tabs'
import { copyAddress, openPortForward, portsLabel, STATE_LABEL, stopPortForwards } from './portforward'
import { usePortForwards } from './store'
import { BackTrail } from '@/features/panes/BackTrail'

const ROW_HEIGHT = 26

const HEALTH: Record<PortForward_State, HealthName> = {
  [PortForward_State.UNSPECIFIED]: 'unknown',
  [PortForward_State.STARTING]: 'progressing',
  [PortForward_State.ACTIVE]: 'ok',
  [PortForward_State.RECONNECTING]: 'warning',
  [PortForward_State.FAILED]: 'error',
  [PortForward_State.STOPPED]: 'unknown',
}

function matches(pf: PortForward, filter: string): boolean {
  const q = filter.trim().toLowerCase()
  if (!q) return true
  const hay = `${pf.target?.context} ${pf.target?.namespace}/${pf.target?.name} ${pf.target?.kind?.kind} ${pf.pod} ${pf.address} ${pf.localPort} ${pf.remotePort} ${pf.portName} ${STATE_LABEL[pf.state]} ${pf.error}`.toLowerCase()
  return q.split(/\s+/).every((w) => hay.includes(w))
}

function formatBytes(n: bigint): string {
  const v = Number(n)
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`
  return `${(v / 1024 / 1024).toFixed(1)} MiB`
}

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

/**
 * The port-forward list (`:pf`), shown as a Tab's Primary Pane. It lists every port-forward of
 * the Backend (all Contexts: local ports are shared). Enter / o opens the URL, c copies the
 * address, Ctrl+D stops (the marked rows, or the cursor row).
 */
export function PortForwardsPane({ tab, focused, active }: { tab: Tab; focused: boolean; active: boolean }) {
  const st = usePortForwards()
  const scope = `pane:${tab.id}:primary`
  const filterRef = useRef<HTMLInputElement>(null)
  const filter = tab.primary.filter ?? ''
  const rows = useMemo(() => st.list.filter((p) => matches(p, filter)), [st.list, filter])
  const [selId, setSelId] = useState<string | undefined>()
  const lastIdx = useRef(0)
  const now = useNow(5000)

  let selIdx = selId ? rows.findIndex((r) => r.id === selId) : -1
  if (selIdx < 0 && rows.length) selIdx = clamp(lastIdx.current, 0, rows.length - 1)
  if (selIdx >= 0) lastIdx.current = selIdx
  const selected = selIdx >= 0 ? rows[selIdx] : undefined

  const tabScope = useTabScope(tab)
  // A Context column when a port-forward isn't in the Tab's one Context.
  const showContext = useMemo(() => tabScope.fleet || st.list.some((p) => p.target?.context !== tabScope.home), [st.list, tabScope])

  // Selection (marked rows) keyed by port-forward id; gone sessions drop out.
  const selKey = selectionKey(tab.id, 'primary')
  const marked = useMarked(selKey)
  useEffect(() => {
    dispatchSelection(selKey, { type: 'content', content: 'portforwards' })
  }, [selKey])
  useEffect(() => {
    if (!st.synced) return
    const ids = new Set(st.list.map((p) => p.id))
    dispatchSelection(selKey, { type: 'prune', exists: (id) => ids.has(id) })
  }, [selKey, st.list, st.synced])
  const markedRows = st.list.filter((p) => marked.has(p.id))
  const targets = () => (markedRows.length ? markedRows : selected ? [selected] : [])

  useEffect(() => {
    if (!active) return
    setPaneStatus(tab.id, { status: st.status, message: st.message, shown: rows.length, total: st.list.length })
  }, [active, tab.id, st.status, st.message, rows.length, st.list.length])

  const move = (delta: number) => {
    if (!rows.length) return
    const base = selIdx < 0 ? (delta > 0 ? -1 : rows.length) : selIdx
    setSelId(rows[clamp(base + delta, 0, rows.length - 1)].id)
  }

  useScope(scope, LEVEL.pane, focused && active)
  const bindings: BindingSpec[] = [
    { keys: ['j', 'arrowdown'], description: 'Next port-forward', group: 'Navigation', handler: () => move(1) },
    { keys: ['k', 'arrowup'], description: 'Previous port-forward', group: 'Navigation', handler: () => move(-1) },
    { keys: ['home'], description: 'First port-forward', group: 'Navigation', handler: () => move(-rows.length) },
    { keys: ['end', 'G'], description: 'Last port-forward', group: 'Navigation', handler: () => move(rows.length) },
    {
      keys: ['enter', 'o'],
      description: 'Open the URL (new browser tab)',
      group: 'Port-forwards',
      handler: () => {
        if (selected) openPortForward(selected)
      },
    },
    {
      keys: ['c'],
      description: 'Copy the address',
      group: 'Port-forwards',
      handler: () => {
        const t = targets()
        if (t.length) copyAddress(t)
      },
    },
    {
      keys: ['ctrl+d'],
      description: markedRows.length ? `Stop (${markedRows.length} selected)` : 'Stop the port-forward',
      group: 'Port-forwards',
      handler: () => {
        const t = targets()
        if (!t.length) return
        dispatchSelection(selKey, { type: 'clear' })
        void stopPortForwards(t)
      },
    },
    {
      keys: ['t'],
      description: 'Go to the target resource',
      group: 'Port-forwards',
      handler: () => {
        const ref = selected?.target
        if (!ref) return
        if (!scopeOf(tab).contexts.includes(ref.context)) {
          const other = useTabs.getState().tabs.find((x) => scopeOf(x).contexts.includes(ref.context))
          if (!other) return
          tabActions.activate(other.id)
          selectInTab(other.id, selFromRef(ref))
          return
        }
        selectInTab(tab.id, selFromRef(ref))
      },
    },
    {
      keys: ['/'],
      description: 'Filter port-forwards',
      group: 'Pane',
      handler: () => {
        filterRef.current?.focus()
        filterRef.current?.select()
      },
    },
    {
      keys: ['escape'],
      description: 'Clear filter',
      group: 'Pane',
      hidden: true,
      handler: () => {
        if (!filter) return false
        tabActions.setFilter(tab.id, 'primary', '')
      },
    },
    {
      keys: [' '],
      description: 'Mark / unmark row, then next',
      group: 'Selection',
      handler: () => {
        if (!selected) return
        dispatchSelection(selKey, { type: 'toggle', id: selected.id })
        move(1)
      },
    },
    { keys: ['ctrl+a', 'meta+a'], description: 'Select all (filtered) rows', group: 'Selection', handler: () => dispatchSelection(selKey, { type: 'all', rows: rows.map((r) => r.id) }) },
    {
      keys: ['escape'],
      description: 'Clear the Selection',
      group: 'Selection',
      hidden: !marked.size,
      handler: () => {
        if (!marked.size) return false
        dispatchSelection(selKey, { type: 'clear' })
      },
    },
  ]
  useKeys(scope, bindings)

  let body: React.ReactNode
  if (!st.synced) {
    body = <SkeletonRows />
  } else if (!st.list.length) {
    body = (
      <EmptyState icon={<Cable className="size-4" />} title="No port-forwards">
        Select a pod, a service or a workload and press <span className="mono">Shift+F</span>. Port-forwards run in the Backend: they survive reloads and closed tabs.
      </EmptyState>
    )
  } else if (!rows.length) {
    body = (
      <EmptyState title={`No port-forwards match “${filter}”`}>
        <span>Esc clears the filter.</span>
      </EmptyState>
    )
  } else {
    const template = ['14px', '96px', showContext && 'minmax(72px,120px)', 'minmax(140px,1fr)', 'minmax(120px,1fr)', '150px', '150px', '52px', 'minmax(80px,1.4fr)'].filter(Boolean).join(' ')
    const head = ['', 'State', showContext && 'Context', 'Target', 'Pod', 'Ports', 'Address', 'Age', 'Error / traffic'].filter((x) => x !== false)
    body = (
      <div className={cn('relative h-full overflow-auto', st.status === 'reconnecting' && 'opacity-60')} role="grid" aria-label="Port-forwards" aria-rowcount={rows.length}>
        <div className="sticky top-0 z-10 grid h-[26px] items-center gap-x-3 border-b border-border bg-bg-subtle/95 px-3 text-2xs font-medium tracking-wide text-fg-subtle uppercase" style={{ gridTemplateColumns: template }} role="row">
          {head.map((h, i) => (
            <span key={i} role="columnheader" className="truncate">
              {h}
            </span>
          ))}
        </div>
        {rows.map((pf) => {
          const sel = pf.id === selected?.id
          const mark = marked.has(pf.id)
          const ms = tsToMs(pf.started)
          const failed = pf.state === PortForward_State.FAILED
          const traffic = pf.connections > 0n ? `${pf.connections} conn · ↓${formatBytes(pf.bytesIn)} ↑${formatBytes(pf.bytesOut)}` : ''
          return (
            <div
              key={pf.id}
              role="row"
              aria-selected={sel}
              data-pf-id={pf.id}
              className={cn('relative grid cursor-default items-center gap-x-3 px-3 text-sm', sel ? (focused ? 'bg-row-selected-focus' : 'bg-row-selected') : mark ? 'bg-accent-soft/60' : 'hover:bg-row-hover', mark && 'shadow-[inset_2px_0_0_var(--color-accent)]')}
              style={{ gridTemplateColumns: template, height: ROW_HEIGHT }}
              onMouseDown={(e) => {
                if (e.button !== 0) return
                tabActions.focus(tab.id, 'primary')
                if (e.ctrlKey || e.metaKey) dispatchSelection(selKey, { type: 'toggle', id: pf.id })
                setSelId(pf.id)
              }}
              onDoubleClick={() => openPortForward(pf)}
            >
              {sel && <span className={cn('absolute top-0 bottom-0 left-0 w-[2px]', focused ? 'bg-accent' : 'bg-fg-subtle/50')} />}
              <span role="gridcell" className="flex items-center">
                <HealthDot health={HEALTH[pf.state]} />
              </span>
              <span role="gridcell" className={cn('truncate text-xs font-medium', failed ? 'text-error' : pf.state === PortForward_State.RECONNECTING ? 'text-warning' : 'text-fg-muted')}>
                {STATE_LABEL[pf.state]}
              </span>
              {showContext && (
                <span role="gridcell" className="mono truncate text-xs text-fg-muted">
                  {pf.target?.context}
                </span>
              )}
              <span role="gridcell" className="flex min-w-0 items-center gap-1.5" title={`${pf.target?.namespace}/${pf.target?.name}`}>
                <KindBadge kind={pf.target?.kind?.kind ?? ''} className="shrink-0" />
                <span className="mono truncate">{pf.target?.name}</span>
              </span>
              <span role="gridcell" className="mono truncate text-xs text-fg-muted">
                {pf.pod || '—'}
              </span>
              <span role="gridcell" className="mono truncate text-xs tabular-nums" title={pf.servicePort ? `local ${pf.localPort} → service port ${pf.servicePort} → pod port ${pf.remotePort}` : `local ${pf.localPort} → pod port ${pf.remotePort}`}>
                {portsLabel(pf)}
                {pf.portName && <span className="text-fg-subtle"> {pf.portName}</span>}
              </span>
              <span role="gridcell" className="truncate">
                {failed ? (
                  <span className="mono text-xs text-fg-subtle line-through">{pf.address}</span>
                ) : (
                  <a
                    href={pf.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono text-xs text-accent hover:underline"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {pf.address}
                  </a>
                )}
              </span>
              <span role="gridcell" className="text-xs text-fg-muted tabular-nums" title={ms ? new Date(ms).toLocaleString() : undefined}>
                {ms ? formatAge(ms, now) : ''}
              </span>
              <span role="gridcell" className={cn('truncate text-xs', pf.error ? (failed ? 'text-error' : 'text-warning') : 'text-fg-subtle')} title={pf.error || traffic || undefined}>
                {pf.error || traffic || '—'}
              </span>
            </div>
          )
        })}
      </div>
    )
  }

  const live = st.list.filter((p) => p.state === PortForward_State.ACTIVE).length
  return (
    <div data-pane={scope} className={cn('pane-frame flex h-full min-h-0 min-w-0 flex-col bg-bg', focused && 'pane-focused')} onMouseDown={() => tabActions.focus(tab.id, 'primary')}>
      <PaneHeader
        title="Port-forwards"
        leading={<BackTrail tab={tab} />}
        subtitle={`${live} active · every Context · 127.0.0.1`}
        focused={focused}
        shown={rows.length}
        total={st.list.length}
        status={st.status}
        message={st.message}
        filter={filter}
        filterRef={filterRef}
        onFilter={(f) => tabActions.setFilter(tab.id, 'primary', f)}
        onFilterDone={() => filterRef.current?.blur()}
        hints={selected && focused ? '↵ open · c copy · ^D stop · t target · Esc back' : undefined}
      />
      {markedRows.length > 0 && (
        <div className="flex h-7 shrink-0 items-center gap-2.5 border-b border-accent/25 bg-accent-soft px-3 text-xs" role="toolbar" aria-label="Selection">
          <span className="font-semibold text-accent tabular-nums">{markedRows.length} selected</span>
          <span className="text-fg-muted">
            · <span className="mono font-medium text-fg">Ctrl+D</span> stop · <span className="mono font-medium text-fg">c</span> copy · <span className="mono font-medium text-fg">Esc</span> clear
          </span>
        </div>
      )}
      <div className="relative min-h-0 flex-1">{body}</div>
    </div>
  )
}
