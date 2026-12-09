import { useEffect, useLayoutEffect, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import { Copy, RotateCw, Square } from 'lucide-react'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { PaneToolbar, StatusDot, ToolbarButton, ToolbarSep } from '@/features/logs/toolbar'
import { stripAnsi } from '@/features/logs/ansi'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { cn, copyText } from '@/lib/utils'
import { cancelRun, useCommandRuns, useCommands, type CommandRun, type RunState } from '@/store/commands'
import { requestRun, shellQuote } from './run'
import { DRAIN } from '@/features/nodes/drain'
import { ui } from '@/store/ui'

const TONE: Record<RunState, { tone: 'ok' | 'warning' | 'error' | 'muted' | 'progressing'; label: string }> = {
  queued: { tone: 'muted', label: 'queued' },
  running: { tone: 'progressing', label: 'running' },
  ok: { tone: 'ok', label: 'done' },
  failed: { tone: 'error', label: 'failed' },
  cancelled: { tone: 'warning', label: 'stopped' },
}

function duration(ms: number | undefined) {
  if (ms === undefined) return ''
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

function runStatus(r: CommandRun) {
  if (r.state === 'ok' || r.state === 'failed') {
    const parts = [r.code !== undefined && r.code >= 0 ? `exit ${r.code}` : '', r.error ?? '', duration(r.durationMs)].filter(Boolean)
    return parts.join(' · ')
  }
  if (r.state === 'cancelled') return ['stopped', duration(r.durationMs)].filter(Boolean).join(' · ')
  return TONE[r.state].label
}

function overall(runs: CommandRun[]): RunState {
  if (runs.some((r) => r.state === 'running' || r.state === 'queued')) return 'running'
  if (runs.some((r) => r.state === 'failed')) return 'failed'
  if (runs.length && runs.every((r) => r.state === 'cancelled')) return 'cancelled'
  return 'ok'
}

/** Output of a custom command (US-7.8): one section per resource, live while it runs. */
export default function CommandPane({ tab, pane, focused }: DockPaneProps) {
  const ids = pane.opts.runs ?? []
  const runs = useCommandRuns(useShallow((s) => ids.map((id) => s.runs[id]).filter((r): r is CommandRun => !!r)))
  const cmd = useCommands((s) => s.commands.find((c) => c.id === pane.opts.commandId))
  const scope = dockScope(pane)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  const state = overall(runs)
  const active = runs.filter((r) => r.state === 'running' || r.state === 'queued')
  const stop = () => active.forEach((r) => cancelRun(r.id))
  const rerun = () => {
    if (active.length) return
    if (pane.opts.commandId === DRAIN.id) {
      ui.dialog({ type: 'drain', tabId: tab.id, context: runs[0]?.context ?? tab.context, targets: [pane.target, ...(pane.opts.refs ?? [])] })
      return
    }
    if (!cmd) {
      toast.error('This command no longer exists', { description: 'It was removed from commands.yaml.' })
      return
    }
    requestRun(tab.id, runs[0]?.context ?? tab.context, cmd, [pane.target, ...(pane.opts.refs ?? [])])
  }
  const copy = () => {
    const text = runs.map((r) => `$ ${shellQuote(r.argv)}\n${stripAnsi(r.output.map((c) => c.text).join(''))}`).join('\n')
    void copyText(text).then((ok) => (ok ? toast.success('Copied the output') : toast.error('Clipboard unavailable')))
  }

  useScope(scope, LEVEL.panel, focused)
  useKeys(scope, [
    { keys: ['x'], description: 'Stop the command', group: 'Command output', hidden: !active.length, handler: () => (active.length ? stop() : false) },
    { keys: ['r'], description: 'Run again', group: 'Command output', handler: rerun },
    { keys: ['Y'], description: 'Copy the output', group: 'Command output', handler: copy },
  ])

  // Follow the output while scrolled to the bottom.
  const size = runs.reduce((n, r) => n + r.output.length + (r.output[r.output.length - 1]?.text.length ?? 0), 0)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [size, runs.length])
  useEffect(() => {
    stick.current = true
  }, [ids.join(',')]) // eslint-disable-line react-hooks/exhaustive-deps

  const multi = runs.length > 1
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="command-pane">
      <PaneToolbar>
        <StatusDot tone={TONE[state].tone} label={multi ? `${TONE[state].label} · ${runs.filter((r) => r.state === 'ok').length}/${runs.length} ok` : TONE[state].label} pulse={state === 'running'} />
        <ToolbarSep />
        <span className="truncate font-medium text-fg">{pane.opts.label ?? cmd?.label ?? 'Command'}</span>
        <span className="truncate text-fg-subtle">{multi ? `${runs.length} resources` : pane.target.name}</span>
        <div className="ml-auto flex items-center gap-0.5">
          {active.length > 0 ? (
            <ToolbarButton onClick={stop} tip="Stop (x)">
              <Square /> Stop
            </ToolbarButton>
          ) : (
            <ToolbarButton onClick={rerun} tip="Run again (r)">
              <RotateCw /> Run again
            </ToolbarButton>
          )}
          <ToolbarButton onClick={copy} tip="Copy the output (Y)" disabled={!runs.length}>
            <Copy />
          </ToolbarButton>
        </div>
      </PaneToolbar>
      <div
        ref={scroller}
        className="mono min-h-0 flex-1 overflow-auto px-3 py-2 text-xs leading-[18px]"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {!runs.length && <div className="text-fg-subtle">This output is gone (the Backend restarted or the page reloaded).</div>}
        {runs.map((r) => (
          <section key={r.id} className={cn(multi && 'mb-3')} data-run-state={r.state}>
            <div className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 break-all text-fg-muted">
                <span className="text-fg-subtle select-none">$ </span>
                {r.argv.length ? shellQuote(r.argv) : `${pane.opts.label ?? r.label} ${r.target.name}`}
              </span>
              <span className={cn('shrink-0 text-2xs', r.state === 'failed' ? 'text-error' : r.state === 'ok' ? 'text-ok' : 'text-fg-subtle')}>{runStatus(r)}</span>
            </div>
            {r.dropped > 0 && <div className="text-fg-subtle">… {r.dropped.toLocaleString()} earlier characters dropped</div>}
            <pre className="break-words whitespace-pre-wrap">
              {r.output.map((c, i) => (
                <span key={i} className={cn(c.stderr && 'text-error/90')}>
                  {stripAnsi(c.text)}
                </span>
              ))}
            </pre>
          </section>
        ))}
      </div>
    </div>
  )
}
