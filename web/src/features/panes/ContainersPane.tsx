import { useEffect, useMemo } from 'react'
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
import { resourceKey, summaryKey, type HealthName } from '@/lib/k8s'

function stateHealth(state: string, ready: boolean): HealthName {
  if (/CrashLoop|Err|OOM|BackOff|Failed/i.test(state)) return 'error'
  if (state.startsWith('terminated:Completed')) return 'ok'
  if (state.startsWith('waiting')) return 'progressing'
  if (state.startsWith('running')) return ready ? 'ok' : 'progressing'
  return 'unknown'
}

/**
 * `containers` Pane View: a pod's containers (user-specs §16.1). Its selection is the pod plus the
 * container under the cursor (`SelRef.container`), which a following `logs` Pane uses.
 */
export function ContainersPane({
  tab,
  paneKey,
  title = 'Containers',
  pod,
  focused,
  active,
  headerExtra,
}: {
  tab: Tab
  paneKey: string
  title?: string
  pod: Summary | undefined
  focused: boolean
  active: boolean
  headerExtra?: React.ReactNode
}) {
  const scope = `pane:${tab.id}:${paneKey}`
  const containers = useMemo(() => (pod?.detail.case === 'pod' ? pod.detail.value.containers : []), [pod])
  const selName = pod && resourceKey(tab.selection[paneKey]) === summaryKey(pod) ? tab.selection[paneKey]?.container : undefined
  const found = containers.findIndex((c) => c.name === selName)
  const cursor = found >= 0 ? found : Math.max(0, containers.findIndex((c) => !c.init))
  const cur = containers[clamp(cursor, 0, containers.length - 1)]
  const setCursor = (fn: (c: number) => number) => {
    const next = containers[clamp(fn(cursor), 0, containers.length - 1)]
    if (pod && next) tabActions.select(tab.id, paneKey, { ...selFromSummary(pod), container: next.name })
  }
  // Keep the selection on this pod (a new pod starts on its first app container).
  useEffect(() => {
    if (!pod || !cur) return
    const sel = tab.selection[paneKey]
    if (resourceKey(sel) !== summaryKey(pod) || sel?.container !== cur.name) tabActions.select(tab.id, paneKey, { ...selFromSummary(pod), container: cur.name })
  }, [pod, cur, tab.id, tab.selection, paneKey])

  const openLogs = (name: string) => {
    if (!pod) return
    tabActions.openDock(tab.id, { type: 'logs', target: selFromSummary(pod), opts: { container: name } }, { preview: true })
  }
  const openShell = (name: string) => {
    if (!pod) return
    const target = selFromSummary(pod)
    if (!ensureWritable(target.context)) return
    if (!protectionOf(target.context).protected) tabActions.openDock(tab.id, { type: 'exec', target, opts: { container: name } })
    else ui.dialog({ type: 'exec', tabId: tab.id, target, containers: [name], chooseFirst: false })
  }

  useScope(scope, LEVEL.pane, focused && active)
  useKeys(scope, [
    { keys: ['j', 'arrowdown'], description: 'Next container', group: 'Navigation', handler: () => setCursor((c) => c + 1) },
    { keys: ['k', 'arrowup'], description: 'Previous container', group: 'Navigation', handler: () => setCursor((c) => c - 1) },
    { keys: ['enter', 'l'], description: 'Logs of the container', group: 'Actions', handler: () => cur && openLogs(cur.name) },
    { keys: ['s'], description: 'Shell into the container', group: 'Actions', handler: () => cur && !cur.init && openShell(cur.name) },
  ])

  return (
    <div className={cn('pane-frame flex h-full min-h-0 flex-col', focused && 'pane-focused')} onMouseDown={() => tabActions.focus(tab.id, paneKey)}>
      <div className={cn('flex h-8 shrink-0 items-center gap-2 border-b border-border px-3', focused ? 'bg-pane-focus-header' : 'bg-bg-subtle')}>
        <span className={cn('size-1.5 rounded-full', focused ? 'bg-accent' : 'bg-transparent')} />
        <span className={cn('text-sm font-semibold tracking-[-0.01em]', focused ? 'text-accent' : 'text-fg-muted')}>{title}</span>
        {headerExtra}
        {pod && <span className="mono truncate text-xs text-fg-subtle">pod/{pod.ref?.name}</span>}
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
                onMouseDown={() => setCursor(() => i)}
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
