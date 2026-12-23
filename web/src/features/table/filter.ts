import type { Column, Summary } from '@/gen/ketui/v1/types_pb'
import { allColumns, type CellEnv, type TableColumn } from './columns'

/**
 * Column filters in a Pane's filter (US-5.5): space-separated `column:value` terms, all of which
 * must match, next to the usual fuzzy name or `label=value` selector (the rest of the text).
 *
 * - `column` is a column key or header title, case-insensitive, or a unique prefix of one
 *   (`st:` → Status); `ns` and `ctx` stand for Namespace and Context.
 * - `value` matches as a case-insensitive substring; `=v` exactly; `>v` `<v` `>=v` `<=v` compare
 *   numbers, ages (`age:>2d`, `1h30m`) and quantities (`cpu:>200m`, `mem:>1Gi`, `restarts:>3`).
 * - A leading `!` negates the term (`status:!Running`).
 */

export type Op = '~' | '=' | '>' | '<' | '>=' | '<='

export interface ColumnTerm {
  column: TableColumn
  op: Op
  value: string
  negate: boolean
}

export interface ParsedFilter {
  /** Free text: a fuzzy name (or `ns/name`) or a label selector, as before. */
  text: string
  terms: ColumnTerm[]
  /** Column names that match no column: such a filter matches no row. */
  unknown: string[]
}

const ALIASES: Record<string, string> = { ns: 'namespace', ctx: 'context', memory: 'mem' }
const TERM = /^([A-Za-z][\w.-]*):(.*)$/

function resolve(name: string, cols: TableColumn[]): TableColumn | undefined {
  const n = ALIASES[name.toLowerCase()] ?? name.toLowerCase()
  const exact = cols.find((c) => c.key.toLowerCase() === n || c.title.toLowerCase() === n)
  if (exact) return exact
  const pre = cols.filter((c) => c.key.toLowerCase().startsWith(n) || c.title.toLowerCase().startsWith(n))
  return pre.length === 1 ? pre[0] : undefined
}

export function parseFilter(filter: string, columns: readonly Column[] = []): ParsedFilter {
  const cols = allColumns(columns)
  const terms: ColumnTerm[] = []
  const unknown: string[] = []
  const rest: string[] = []
  for (const tok of filter.trim().split(/\s+/).filter(Boolean)) {
    const m = TERM.exec(tok)
    if (!m) {
      rest.push(tok)
      continue
    }
    let v = m[2]
    if (!v || v === '!') continue // still typing
    const col = resolve(m[1], cols)
    if (!col) {
      unknown.push(m[1])
      continue
    }
    const negate = v.startsWith('!')
    if (negate) v = v.slice(1)
    const op = (/^(>=|<=|>|<|=)/.exec(v)?.[1] ?? '~') as Op
    v = v.slice(op === '~' ? 0 : op.length)
    if (!v) continue
    terms.push({ column: col, op, value: v, negate })
  }
  return { text: rest.join(' '), terms, unknown }
}

/** Whether the filter needs live metrics (a `cpu:` or `mem:` term). */
export function usesMetrics(pf: ParsedFilter): boolean {
  return pf.terms.some((t) => t.column.key === 'cpu' || t.column.key === 'mem')
}

function matchesTerm(s: Summary, t: ColumnTerm, env: CellEnv): boolean {
  if (t.op === '~' || t.op === '=') {
    const cell = t.column.text(s, env).toLowerCase()
    const want = t.value.toLowerCase()
    return t.op === '=' ? cell === want : cell.includes(want)
  }
  const [a, b] = [t.column.number(s, env), t.column.parse(t.value)] // NaN: every comparison is false
  return t.op === '>' ? a > b : t.op === '<' ? a < b : t.op === '>=' ? a >= b : a <= b
}

/** Whether a row passes every column term (the free text is `matchesFilter`'s). */
export function matchesTerms(s: Summary, pf: ParsedFilter, env: CellEnv): boolean {
  return !pf.unknown.length && pf.terms.every((t) => matchesTerm(s, t, env) !== t.negate)
}
