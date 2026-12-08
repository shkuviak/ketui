import { useEffect, useMemo, useState } from 'react'
import { FileText, SquareTerminal } from 'lucide-react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { cn, clamp } from '@/lib/utils'
import { HealthDot } from '@/components/HealthDot'
import { tabActions, type Tab } from '@/store/tabs'
import { selFromSummary } from '@/features/actions/navigate'
import { ensureWritable, protectionOf } from '@/features/actions/protection'
import { ui } from '@/store/ui'
import { EmptyState } from './ResourcePane'
import type { HealthName } from '@/lib/k8s'

function stateHealth(state: string, ready: boolean): HealthName {
  if (/CrashLoop|Err|OOM|BackOff|Failed/i.test(state)) return 'error'
  if (state.startsWith('terminated:Completed')) return 'ok'
  if (state.startsWith('waiting')) return 'progressing'
  if (state.startsWith('running')) return ready ? 'ok' : 'progressing'
  return 'unknown'
}

/** "Containers & logs" Linked Pane for a Pod primary (user-specs §5.2). */
export function ContainersPane({ tab, pod, focused, active }: { tab: Tab; pod: Summary | undefined; focused: boolean; active: boolean }) {
  const scope = `pane:${tab.id}:linked:1`
  const containers = useMemo(() => (pod?.detail.case === 'pod' ? pod.detail.value.containers : []), [pod])
  const [cursor, setCursor] = useState(0)
  useEffect(() => setCursor(0), [pod?.ref?.uid])
  const cur = containers[clamp(cursor, 0, containers.length - 1)]

  const openLogs = (name: string) => {
    if (!pod) return
    tabActions.openDock(tab.id, { type: 'logs', target: selFromSummary(pod), opts: { container: name } })
  }
  const openShell = (name: string) => {
    if (!pod || !ensureWritable(tab.context)) return
    const target = selFromSummary(pod)
    if (!protectionOf(tab.context).protected) tabActions.openDock(tab.id, { type: 'exec', target, opts: { container: name } })
    else ui.dialog({ type: 'exec', tabId: tab.id, context: tab.context, target, containers: [name], chooseFirst: false })
  }

  useScope(scope, LEVEL.pane, focused && active)
  useKeys(scope, [
    { keys: ['j', 'arrowdown'], description: 'Next container', group: 'Navigation', handler: () => setCursor((c) => clamp(c + 1, 0, containers.length - 1)) },
    { keys: ['k', 'arrowup'], description: 'Previous container', group: 'Navigation', handler: () => setCursor((c) => clamp(c - 1, 0, containers.length - 1)) },
    { keys: ['enter', 'l'], description: 'Logs of the container', group: 'Actions', handler: () => cur && openLogs(cur.name) },
    { keys: ['s'], description: 'Shell into the container', group: 'Actions', handler: () => cur && !cur.init && openShell(cur.name) },
  ])

  return (
    <div className={cn('pane-frame flex h-full min-h-0 flex-col', focused && 'pane-focused')} onMouseDown={() => tabActions.focus(tab.id, 'linked:1')}>
      <div className={cn('flex h-8 shrink-0 items-center gap-2 border-b border-border px-3', focused ? 'bg-pane-focus-header' : 'bg-bg-subtle')}>
        <span className={cn('size-1.5 rounded-full', focused ? 'bg-accent' : 'bg-transparent')} />
        <span className={cn('text-sm font-semibold tracking-[-0.01em]', focused ? 'text-accent' : 'text-fg-muted')}>Containers</span>
        <span className="text-xs text-fg-subtle tabular-nums">{containers.length}</span>
        <div className="flex-1" />
        {focused && <span className="text-2xs text-fg-subtle">↵ logs · s shell</span>}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {!pod ? (
          <EmptyState title="Select a pod" />
        ) : (
          containers.map((c, i) => {
            const sel = i === cursor
            return (
              <div
                key={c.name + (c.init ? ':init' : '')}
                className={cn('group relative grid h-[30px] grid-cols-[minmax(120px,1.2fr)_minmax(90px,1fr)_48px_minmax(120px,1.6fr)_auto] items-center gap-3 px-3 text-sm', sel ? (focused ? 'bg-row-selected-focus' : 'bg-row-selected') : 'hover:bg-row-hover')}
                onMouseDown={() => setCursor(i)}
                onDoubleClick={() => openLogs(c.name)}
              >
                {sel && <span className={cn('absolute inset-y-0 left-0 w-[2px]', focused ? 'bg-accent' : 'bg-fg-subtle/50')} />}
                <span className="flex min-w-0 items-center gap-2">
                  <HealthDot health={stateHealth(c.state, c.ready)} />
                  <span className="mono truncate">{c.name}</span>
                  {c.init && <span className="rounded bg-bg-muted px-1 text-2xs text-fg-muted">init</span>}
                </span>
                <span className="truncate text-xs text-fg-muted">{c.state.replace(/^(\w+):/, '$1 · ')}</span>
                <span className={cn('text-right text-xs tabular-nums', c.restarts > 5 ? 'text-warning' : 'text-fg-muted')}>{c.restarts}↻</span>
                <span className="mono truncate text-xs text-fg-subtle" title={c.image}>
                  {c.image}
                </span>
                <span className="flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                  <button type="button" className="rounded p-1 text-fg-subtle hover:bg-bg-muted hover:text-fg" title="Logs" onClick={() => openLogs(c.name)}>
                    <FileText className="size-3.5" />
                  </button>
                  {!c.init && (
                    <button type="button" className="rounded p-1 text-fg-subtle hover:bg-bg-muted hover:text-fg" title="Shell" onClick={() => openShell(c.name)}>
                      <SquareTerminal className="size-3.5" />
                    </button>
                  )}
                </span>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
