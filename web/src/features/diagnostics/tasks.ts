import { Task_Kind, type Task } from '@/gen/ketui/v1/diagnostics_pb'
import { formatAge, tsToMs } from '@/lib/time'

/** A task that runs longer than this is worth a look. */
export const SLOW_MS = 5_000
/** Longer than this, it probably blocks something. */
export const STUCK_MS = 20_000

/** One line of the ongoing tasks. */
export interface TaskRow {
  key: string
  context: string
  kind: Task_Kind
  title: string
  detail: string
  error: string
  started: number
}

/**
 * The ongoing tasks to show, longest running first. The requests that wait for their turn are one row
 * per Context, as old as the oldest: opening a Context queues dozens of them.
 */
export function ongoingRows(running: readonly Task[]): TaskRow[] {
  const rows: TaskRow[] = []
  const queued = new Map<string, { row: TaskRow; count: number }>()
  for (const t of running) {
    const row = { key: String(t.id), context: t.context, kind: t.kind, title: t.title, detail: t.detail, error: t.error, started: tsToMs(t.started) }
    if (t.kind !== Task_Kind.QUEUED) {
      rows.push(row)
      continue
    }
    const q = queued.get(t.context)
    if (q) {
      q.count++
      q.row.started = Math.min(q.row.started, row.started)
    } else {
      queued.set(t.context, { row: { ...row, key: `queued:${t.context}`, detail: '' }, count: 1 })
    }
  }
  for (const { row, count } of queued.values()) {
    rows.push({ ...row, title: count === 1 ? '1 request waiting for its turn' : `${count} requests waiting for their turn` })
  }
  return rows.sort((a, b) => a.started - b.started)
}

export type Pace = 'ok' | 'slow' | 'stuck'

export function paceOf(started: number, now: number): Pace {
  const ms = now - started
  return ms >= STUCK_MS ? 'stuck' : ms >= SLOW_MS ? 'slow' : 'ok'
}

/** How long something took: `40 ms`, `3.2 s`, then `1m20s`. */
export function formatElapsed(from: number, to: number): string {
  const ms = Math.max(0, to - from)
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return formatAge(from, to)
}
