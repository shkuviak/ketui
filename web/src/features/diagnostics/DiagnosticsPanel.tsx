import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Copy, TriangleAlert, X } from 'lucide-react'
import { toast } from 'sonner'
import { LogEntry_Level, Task_Kind, Task_State, type LogEntry, type Task } from '@/gen/ketui/v1/diagnostics_pb'
import { PaneToolbar, StatusDot, ToolbarButton, ToolbarToggle } from '@/features/logs/toolbar'
import { useNow } from '@/lib/hooks'
import { tsToMs } from '@/lib/time'
import { cn, copyText } from '@/lib/utils'
import { ui, useUi } from '@/store/ui'
import { attrsText, clockTime, filterLogs, LEVEL_NAME, logLine } from './logs'
import { useBackendLogs, useTasks } from './store'
import { formatElapsed, ongoingRows, paceOf, type Pace, type TaskRow } from './tasks'

/** How many log lines are drawn; the filter searches all of them. */
const SHOWN_LOGS = 500

const PACE: Record<Pace, { text: string; dot: string }> = {
  ok: { text: 'text-fg-muted', dot: 'bg-progressing' },
  slow: { text: 'text-warning', dot: 'bg-warning' },
  stuck: { text: 'text-error', dot: 'bg-error' },
}

const STATE: Record<Task_State, { label: string; cls: string }> = {
  [Task_State.UNSPECIFIED]: { label: '', cls: '' },
  [Task_State.RUNNING]: { label: 'running', cls: 'text-progressing' },
  [Task_State.DONE]: { label: 'done', cls: 'text-ok' },
  [Task_State.FAILED]: { label: 'failed', cls: 'text-error' },
  [Task_State.CANCELLED]: { label: 'stopped', cls: 'text-fg-subtle' },
}

const LEVEL_CLASS: Record<LogEntry_Level, string> = {
  [LogEntry_Level.UNSPECIFIED]: 'text-fg-subtle',
  [LogEntry_Level.DEBUG]: 'text-fg-subtle',
  [LogEntry_Level.INFO]: 'text-fg-muted',
  [LogEntry_Level.WARN]: 'text-warning',
  [LogEntry_Level.ERROR]: 'text-error',
}

/**
 * What the Backend is doing (user-specs §20): its ongoing tasks and its logs. It belongs to the app,
 * not to a Tab: it stays next to the Pane that is slow, and through a change of Tab or Context.
 */
export function DiagnosticsPanel() {
  const open = useUi((s) => s.diagnostics)
  if (!open) return null
  return (
    <section aria-label="Diagnostics" data-testid="diagnostics" className="grid h-[38vh] min-h-48 shrink-0 grid-cols-2 border-t border-border-strong bg-bg">
      <TasksView />
      <LogsView />
    </section>
  )
}

function TasksView() {
  const { data, live, message } = useTasks()
  const now = useNow(1000)
  const ongoing = ongoingRows(data.running)
  return (
    <div className="flex min-h-0 min-w-0 flex-col border-r border-border">
      <PaneToolbar>
        <span className="font-medium text-fg">Ongoing tasks</span>
        <span className="text-fg-subtle tabular-nums">{ongoing.length}</span>
        {!live && <Disconnected message={message} />}
      </PaneToolbar>
      <div className="min-h-0 flex-1 overflow-auto py-1 text-xs">
        <ul aria-label="Ongoing tasks">
          {ongoing.map((r) => (
            <OngoingTask key={r.key} row={r} now={now} />
          ))}
        </ul>
        {live && !ongoing.length && <div className="px-3 py-1 text-fg-subtle">Nothing is running.</div>}
        {data.finished.length > 0 && (
          <>
            <div className="mt-2 border-t border-border px-3 pt-2 pb-1 text-2xs font-medium text-fg-subtle uppercase">Finished</div>
            <ul aria-label="Finished tasks">
              {data.finished.map((t) => (
                <FinishedTask key={String(t.id)} task={t} />
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}

function OngoingTask({ row, now }: { row: TaskRow; now: number }) {
  const pace = paceOf(row.started, now)
  return (
    <li data-pace={pace} className="px-3 py-0.5 hover:bg-row-hover">
      <div className="flex items-center gap-2">
        <span className={cn('size-1.5 shrink-0 animate-pulse-soft rounded-full', PACE[pace].dot)} />
        <TaskText context={row.context} title={row.title} detail={row.detail} request={row.kind === Task_Kind.REQUEST} />
        <span className={cn('shrink-0 tabular-nums', PACE[pace].text, pace !== 'ok' && 'font-medium')}>{formatElapsed(row.started, now)}</span>
      </div>
      {row.error && <TaskError text={`${row.error} (trying again)`} />}
    </li>
  )
}

function FinishedTask({ task: t }: { task: Task }) {
  const s = STATE[t.state]
  return (
    <li className="px-3 py-0.5 hover:bg-row-hover">
      <div className="flex items-center gap-2">
        <TaskText context={t.context} title={t.title} detail={t.detail} request={t.kind === Task_Kind.REQUEST} />
        <span className={cn('shrink-0', s.cls)}>{s.label}</span>
        <span className="w-14 shrink-0 text-right text-fg-subtle tabular-nums">{formatElapsed(tsToMs(t.started), tsToMs(t.ended))}</span>
      </div>
      {t.error && <TaskError text={t.error} />}
    </li>
  )
}

function TaskText({ context, title, detail, request }: { context: string; title: string; detail: string; request: boolean }) {
  return (
    <>
      <span className="mono w-28 shrink-0 truncate text-fg-subtle" title={context}>
        {context}
      </span>
      <span className="min-w-0 flex-1 truncate" title={title}>
        <span className={cn(request ? 'mono text-fg-muted' : 'text-fg')}>{title}</span>
        {detail && <span className="ml-2 text-fg-subtle">{detail}</span>}
      </span>
    </>
  )
}

function TaskError({ text }: { text: string }) {
  return <div className="pl-3.5 break-words text-error">{text}</div>
}

function LogsView() {
  const { data, live, message } = useBackendLogs()
  const [filter, setFilter] = useState('')
  const [warnings, setWarnings] = useState(false)
  const matching = useMemo(() => filterLogs(data, filter, warnings), [data, filter, warnings])
  const shown = matching.slice(-SHOWN_LOGS)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  // Follow the logs while scrolled to the bottom.
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [matching])

  const copy = () => void copyText(matching.map(logLine).join('\n')).then((ok) => (ok ? toast.success('Copied the logs') : toast.error('Clipboard unavailable')))

  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      <PaneToolbar>
        <span className="font-medium text-fg">Backend logs</span>
        {!live && <Disconnected message={message} />}
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return
            if (filter) setFilter('')
            else e.currentTarget.blur()
          }}
          placeholder="Filter"
          aria-label="Filter the Backend logs"
          spellCheck={false}
          className="mono ml-2 h-6 min-w-0 flex-1 rounded-md border border-border bg-bg px-2 text-xs outline-none placeholder:text-fg-subtle focus:border-accent"
        />
        <ToolbarToggle pressed={warnings} onClick={() => setWarnings(!warnings)} label="Warnings" tip="Only warnings and errors" icon={<TriangleAlert />} />
        <ToolbarButton onClick={copy} tip="Copy the logs shown by the filter" disabled={!matching.length}>
          <Copy />
        </ToolbarButton>
        <ToolbarButton onClick={() => ui.toggleDiagnostics(false)} tip="Close the diagnostics">
          <X />
          <span className="sr-only">Close the diagnostics</span>
        </ToolbarButton>
      </PaneToolbar>
      <div
        ref={scroller}
        role="log"
        aria-label="Backend logs"
        className="mono min-h-0 flex-1 overflow-auto px-3 py-1 text-xs leading-[18px]"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {matching.length > shown.length && <div className="text-fg-subtle">… {(matching.length - shown.length).toLocaleString()} earlier lines: filter to find them</div>}
        {live && !shown.length && <div className="text-fg-subtle">{data.length ? 'No line matches.' : 'No logs yet.'}</div>}
        {shown.map((e) => (
          <LogLine key={String(e.seq)} entry={e} />
        ))}
      </div>
    </div>
  )
}

function LogLine({ entry: e }: { entry: LogEntry }) {
  return (
    <div className="break-words whitespace-pre-wrap">
      <span className="text-fg-subtle">{clockTime(e)}</span> <span className={LEVEL_CLASS[e.level]}>{LEVEL_NAME[e.level].padEnd(5)}</span> <span className="text-fg">{e.message}</span>{' '}
      <span className="text-fg-muted">{attrsText(e)}</span>
    </div>
  )
}

function Disconnected({ message }: { message: string }) {
  return (
    <span title={message}>
      <StatusDot tone="warning" label="connecting…" pulse />
    </span>
  )
}
