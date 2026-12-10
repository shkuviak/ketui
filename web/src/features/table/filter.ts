import { ColumnType, type Column, type Summary } from '@/gen/ketui/v1/types_pb'
import { parseQuantity } from '@/lib/k8s'
import { formatAge, parseDuration, parseTime, tsToMs } from '@/lib/time'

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
  /** The resolved column key. */
  key: string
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

/** Values the filter compares, beyond the Backend's per-kind fields. */
export type Metric = (s: Summary, which: 'cpu' | 'mem') => number

interface Col {
  key: string
  title: string
  type?: ColumnType
}

const BUILT_IN: Col[] = [
  { key: 'name', title: 'Name' },
  { key: 'namespace', title: 'Namespace' },
  { key: 'context', title: 'Context' },
  { key: 'kind', title: 'Kind' },
  { key: 'status', title: 'Status' },
  { key: 'age', title: 'Age', type: ColumnType.AGE },
  { key: 'cpu', title: 'CPU', type: ColumnType.QUANTITY },
  { key: 'mem', title: 'Memory', type: ColumnType.QUANTITY },
]
const ALIASES: Record<string, string> = { ns: 'namespace', ctx: 'context', memory: 'mem' }
const TERM = /^([A-Za-z][\w.-]*):(.*)$/

/** The columns a filter can name: the kind's columns first (they win over built-ins of the same key). */
function filterColumns(columns: readonly Column[]): Col[] {
  const out: Col[] = columns.map((c) => ({ key: c.key, title: c.title, type: c.type }))
  for (const b of BUILT_IN) if (!out.some((c) => c.key === b.key)) out.push(b)
  return out
}

function resolve(name: string, cols: Col[]): Col | undefined {
  const n = ALIASES[name.toLowerCase()] ?? name.toLowerCase()
  const exact = cols.find((c) => c.key.toLowerCase() === n || c.title.toLowerCase() === n)
  if (exact) return exact
  const pre = cols.filter((c) => c.key.toLowerCase().startsWith(n) || c.title.toLowerCase().startsWith(n))
  return pre.length === 1 ? pre[0] : undefined
}

export function parseFilter(filter: string, columns: readonly Column[] = []): ParsedFilter {
  const cols = filterColumns(columns)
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
    terms.push({ key: col.key, op, value: v, negate })
  }
  return { text: rest.join(' '), terms, unknown }
}

/** Whether the filter needs live metrics (a `cpu:` or `mem:` term). */
export function usesMetrics(pf: ParsedFilter): boolean {
  return pf.terms.some((t) => t.key === 'cpu' || t.key === 'mem')
}

function cellText(s: Summary, key: string, metric: Metric | undefined, now: number): string {
  switch (key) {
    case 'name':
      return s.ref?.name ?? ''
    case 'namespace':
      return s.ref?.namespace ?? ''
    case 'context':
      return s.ref?.context ?? ''
    case 'kind':
      return s.ref?.kind?.kind ?? ''
    case 'status':
      return s.fields.status ?? s.status
    case 'age':
      return formatAge(s.fields.age ? parseTime(s.fields.age) : tsToMs(s.created), now)
    case 'cpu':
    case 'mem': {
      const v = metric?.(s, key) ?? -1
      return v < 0 ? '' : String(v)
    }
  }
  return s.fields[key] ?? ''
}

/** A cell and a term's value as comparable numbers (NaN when either isn't one). */
function numbers(s: Summary, t: ColumnTerm, col: Col | undefined, metric: Metric | undefined, now: number): [number, number] {
  if (t.key === 'cpu' || t.key === 'mem') {
    const v = metric?.(s, t.key) ?? -1
    // CPU metrics are millicores, memory bytes.
    const want = parseQuantity(t.value) * (t.key === 'cpu' ? 1000 : 1)
    return [v < 0 ? Number.NaN : v, want]
  }
  if (col?.type === ColumnType.AGE) {
    const from = t.key === 'age' && !s.fields.age ? tsToMs(s.created) : parseTime(s.fields[t.key] ?? '')
    return [from ? now - from : Number.NaN, parseDuration(t.value)]
  }
  const cell = cellText(s, t.key, metric, now)
  if (col?.type === ColumnType.QUANTITY) return [parseQuantity(cell), parseQuantity(t.value)]
  return [parseFloat(cell), parseFloat(t.value)]
}

export interface MatchContext {
  columns: readonly Column[]
  metric?: Metric
  now?: number
}

/** Whether a row passes every column term (the free text is `matchesFilter`'s). */
export function matchesTerms(s: Summary, pf: ParsedFilter, ctx: MatchContext): boolean {
  if (pf.unknown.length) return false
  if (!pf.terms.length) return true
  const now = ctx.now ?? Date.now()
  const cols = filterColumns(ctx.columns)
  for (const t of pf.terms) {
    let ok: boolean
    const col = cols.find((c) => c.key === t.key)
    if (t.op === '~' || t.op === '=') {
      // Ages match as shown (`3d`), not as the timestamp behind them.
      const raw = col?.type === ColumnType.AGE && t.key !== 'age' ? formatAge(parseTime(s.fields[t.key] ?? ''), now) : cellText(s, t.key, ctx.metric, now)
      const cell = raw.toLowerCase()
      const want = t.value.toLowerCase()
      ok = t.op === '=' ? cell === want : cell.includes(want)
    } else {
      const [a, b] = numbers(s, t, col, ctx.metric, now)
      if (Number.isNaN(a) || Number.isNaN(b)) ok = false
      else ok = t.op === '>' ? a > b : t.op === '<' ? a < b : t.op === '>=' ? a >= b : a <= b
    }
    if (ok === t.negate) return false
  }
  return true
}
