import type { Summary } from '@/gen/ketui/v1/types_pb'
import { cellText, type MetricOf, type ViewColumn } from '@/features/table/columns'

/** What a resource Pane shows, for a copy as Markdown (a write-up, an incident report). */
export interface ViewSnapshot {
  /** The view's name, as in the Pane header ("Pods"). */
  title: string
  contexts: string[]
  /** Namespace Scope; empty = all namespaces. */
  namespaces: string[]
  filter: string
  columns: ViewColumn[]
  /** Rows in view order: the filtered rows, or the Selection when rows are marked. */
  rows: Summary[]
  /** Rows the Pane shows (filtered), when `rows` is a Selection of them. */
  shownOf?: number
  metric?: MetricOf
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Local date and time with its UTC offset: `2026-12-16 - 14:03 (UTC+01:00)`. */
export function stamp(d: Date): string {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return `${date} - ${pad(d.getHours())}:${pad(d.getMinutes())} (UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)})`
}

/** A table cell: one line, pipes escaped. */
function cell(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim()
}

/** The view as Markdown: a title, the time it was taken, its scope, and the table as shown. */
export function viewMarkdown(v: ViewSnapshot, now: Date): string {
  const out = [`# ${v.title} - ${v.contexts.join(', ')}`, `# ${stamp(now)}`, '']
  const scope: string[] = []
  if (v.namespaces.length) scope.push(`Namespace${v.namespaces.length > 1 ? 's' : ''}: ${v.namespaces.join(', ')}`)
  if (v.filter) scope.push(`Filter: \`${v.filter}\``)
  if (v.shownOf !== undefined) scope.push(`Selection: ${v.rows.length} of ${v.shownOf}`)
  if (scope.length) out.push(scope.join(' · '), '')
  if (!v.rows.length) {
    out.push('_No rows._')
    return out.join('\n') + '\n'
  }
  const ms = now.getTime()
  out.push(`| ${v.columns.map((c) => cell(c.title)).join(' | ')} |`)
  out.push(`|${v.columns.map((c) => (c.align === 'right' ? '---:' : '---')).join('|')}|`)
  for (const r of v.rows) out.push(`| ${v.columns.map((c) => cell(cellText(c, r, ms, v.metric))).join(' | ')} |`)
  return out.join('\n') + '\n'
}
