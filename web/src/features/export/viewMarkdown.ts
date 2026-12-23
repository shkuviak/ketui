import type { Summary } from '@/gen/ketui/v1/types_pb'
import type { MetricOf, TableColumn } from '@/features/table/columns'

/** What a resource Pane shows, for a copy as Markdown (a write-up, an incident report). */
export interface ViewSnapshot {
  /** The view's name, as in the Pane header ("Pods"). */
  title: string
  contexts: string[]
  /** Namespace Scope; empty = all namespaces. */
  namespaces: string[]
  filter: string
  columns: TableColumn[]
  /** Rows in view order: the filtered rows, or the Selection when rows are marked. */
  rows: Summary[]
  /** Rows the Pane shows (filtered), when `rows` is a Selection of them. */
  shownOf?: number
  metric?: MetricOf
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Local date and time with its UTC offset: `2026-12-16 14:03 UTC+01:00`. */
export function stamp(d: Date): string {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())} UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** A table cell: one line, pipes escaped. */
function cell(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim()
}

/**
 * The view as Markdown: one caption line (view, Contexts, time, scope) and the table as shown.
 * The caption is not a heading, so a paste doesn't add sections to the write-up it lands in.
 */
export function viewMarkdown(v: ViewSnapshot, now: Date): string {
  const caption = [`**${v.title}**`, v.contexts.join(', '), stamp(now)]
  if (v.namespaces.length) caption.push(`namespace${v.namespaces.length > 1 ? 's' : ''} ${v.namespaces.join(', ')}`)
  if (v.filter) caption.push(`filter \`${v.filter}\``)
  if (v.shownOf !== undefined) caption.push(`${v.rows.length} of ${v.shownOf} selected`)
  const out = [caption.join(' · '), '']
  if (!v.rows.length) {
    out.push('_No rows._')
    return out.join('\n') + '\n'
  }
  const env = { now: now.getTime(), metric: v.metric }
  out.push(`| ${v.columns.map((c) => cell(c.title)).join(' | ')} |`)
  out.push(`|${v.columns.map((c) => (c.align === 'right' ? '---:' : '---')).join('|')}|`)
  for (const r of v.rows) out.push(`| ${v.columns.map((c) => cell(c.text(r, env))).join(' | ')} |`)
  return out.join('\n') + '\n'
}
