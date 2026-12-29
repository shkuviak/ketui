import { Task_Kind, Task_State, type Task } from '@/gen/ketui/v1/diagnostics_pb'
import { PaneToolbar } from '@/features/logs/toolbar'
import { useNow } from '@/lib/hooks'
import { tsToMs } from '@/lib/time'
import { cn } from '@/lib/utils'
import { Disconnected } from './Disconnected'
import { useTasks } from './store'
import { formatElapsed, ongoingRows, paceOf, taskDetail, taskTitle, type Pace, type TaskRow } from './tasks'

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

/** The ongoing tasks, then the last finished ones. */
export function TasksView() {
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
        <TaskText context={t.context} title={taskTitle(t)} detail={taskDetail(t)} request={t.kind === Task_Kind.REQUEST} />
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
