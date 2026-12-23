import { ColumnType, type Column, type Kind, type Summary } from '@/gen/ketui/v1/types_pb'
import { formatBytes, formatCpu, isPod, NODE, parseQuantity, sameKind } from '@/lib/k8s'
import { formatAge, parseDuration, parseTime, tsToMs } from '@/lib/time'
import { isEventTable, METRIC_WIDTH, sizeOf, STATUS_MIN, wantsGenericStatus, type ColSize } from './fit'

/** A row's latest metric value (CPU millis / memory bytes), or undefined without metrics. */
export type MetricOf = (s: Summary, which: 'cpu' | 'mem') => number | undefined

/** What a cell depends on besides its row. */
export interface CellEnv {
  now: number
  metric?: MetricOf
}

export type SortValue = string | number

/**
 * A column of a resource table: all that is known about it but how its cells are drawn (cells.tsx). The
 * table, filters, sorts and exports all read a cell through it, so what is shown is what filters and sorts.
 */
export interface TableColumn {
  /** Its name in Layouts, filters and sorts: `name`, `context`, `kind`, `namespace`, `status`, `age`, `cpu`, `mem` or the kind's Column key. */
  key: string
  title: string
  type: ColumnType
  align?: 'right'
  size: ColSize
  /** The cell as the table shows it (with the names the table only shows on hover). */
  text: (s: Summary, env: CellEnv) => string
  /** The cell as a number to compare; NaN when it isn't one. Ages are in ms. */
  number: (s: Summary, env: CellEnv) => number
  /** A filter's value (`>1Gi`, `>2d`) on the scale of `number`. */
  parse: (value: string) => number
  sort: (s: Summary, env: CellEnv) => SortValue
}

type Spec = Pick<TableColumn, 'key' | 'title' | 'size' | 'text'> & Partial<TableColumn>

function column(c: Spec): TableColumn {
  const type = c.type ?? ColumnType.STRING
  const right = type === ColumnType.NUMBER || type === ColumnType.QUANTITY || type === ColumnType.AGE
  const parse = type === ColumnType.QUANTITY ? parseQuantity : parseFloat
  const number = c.number ?? ((s, env) => parse(c.text(s, env)))
  const byNumber = (s: Summary, env: CellEnv) => {
    const n = number(s, env)
    return Number.isNaN(n) ? -Infinity : n
  }
  return { type, align: right ? 'right' : undefined, parse, number, sort: right ? byNumber : c.text, ...c }
}

/** An age column. Ascending is youngest first, like kubectl; rows without a time come last. */
function ageColumn(c: Pick<TableColumn, 'key' | 'title' | 'size'>, time: (s: Summary) => number): TableColumn {
  return column({
    ...c,
    type: ColumnType.AGE,
    text: (s, { now }) => formatAge(time(s), now),
    number: (s, { now }) => (time(s) ? now - time(s) : Number.NaN),
    parse: parseDuration,
    sort: (s) => -time(s),
  })
}

function metricColumn(key: 'cpu' | 'mem', title: string, format: (v: number) => string, unit: number): TableColumn {
  const number: TableColumn['number'] = (s, { metric }) => metric?.(s, key) ?? Number.NaN
  return column({
    key,
    title,
    type: ColumnType.QUANTITY,
    // A sparkline column is one unit: shown whole or hidden, after the kind's optional columns.
    size: { min: METRIC_WIDTH, max: METRIC_WIDTH, grow: 0, priority: 0.5 },
    text: (s, env) => {
      const v = number(s, env)
      return Number.isNaN(v) ? '' : format(v)
    },
    number,
    parse: (v) => parseQuantity(v) * unit,
  })
}

const statusText = (s: Summary, own = '') => (s.deleting ? 'Terminating' : own || s.status)

const NAME = column({ key: 'name', title: 'Name', size: { min: 224, grow: 0, priority: 0, flex: true }, text: (s) => s.ref?.name ?? '' })
const CONTEXT = column({ key: 'context', title: 'Context', size: { min: 90, max: 180, grow: 0.4, priority: 0.5 }, text: (s) => s.ref?.context ?? '' })
const KIND = column({ key: 'kind', title: 'Kind', size: { min: 80, max: 140, grow: 0.3, priority: 0.25 }, text: (s) => s.ref?.kind?.kind ?? '' })
const NAMESPACE = column({ key: 'namespace', title: 'Namespace', size: { min: 90, max: 160, grow: 0.4, priority: 0.25 }, text: (s) => s.ref?.namespace ?? '' })
const STATUS = column({ key: 'status', title: 'Status', size: { min: STATUS_MIN, max: 150, grow: 0.1, priority: 0 }, text: (s) => statusText(s, s.fields.status) })
const AGE = ageColumn({ key: 'age', title: 'Age', size: { min: 52, max: 64, grow: 0, priority: 0 } }, (s) => (s.fields.age ? parseTime(s.fields.age) : tsToMs(s.created)))
const CPU = metricColumn('cpu', 'CPU', formatCpu, 1000) // millicores
const MEM = metricColumn('mem', 'Memory', formatBytes, 1)

const BUILT_IN = [NAME, NAMESPACE, CONTEXT, KIND, STATUS, AGE, CPU, MEM]
/** These name a row: a kind's own column of the same key adds nothing. */
const IDENTITY = new Set(['name', 'namespace', 'context'])

/** `1/3` sorts by how much of it is ready. */
function readyRatio(text: string): SortValue {
  const m = /^(\d+)\/(\d+)$/.exec(text)
  if (!m) return text
  return Number(m[2]) ? Number(m[1]) / Number(m[2]) : 1
}

/** One of a kind's declared columns. */
function declared(c: Column, kind?: string): TableColumn {
  const { key, title, type } = c
  const base = { key, title, type, size: sizeOf(c, kind) }
  const raw = (s: Summary) => s.fields[key] ?? ''
  if (type === ColumnType.AGE) return ageColumn(base, (s) => parseTime(raw(s)))
  if (key === 'status') return column({ ...base, text: (s) => statusText(s, raw(s)) })
  if (key === 'ready' && type === ColumnType.STRING) return column({ ...base, text: raw, sort: (s) => readyRatio(raw(s)) })
  return column({ ...base, text: raw })
}

const declaredColumns = (columns: readonly Column[], kind?: string) => columns.filter((c) => !IDENTITY.has(c.key)).map((c) => declared(c, kind))

/** Every column a filter or a sort can name, shown or not: the kind's, then the built-in ones it doesn't replace. */
export function allColumns(columns: readonly Column[]): TableColumn[] {
  const own = declaredColumns(columns)
  return [...own, ...BUILT_IN.filter((b) => !own.some((c) => c.key === b.key))]
}

/** A kind's columns with those of a Relation, which come before the age. */
export function withExtraColumns(columns: Column[], extra: Column[] | undefined): Column[] {
  if (!extra?.length) return columns
  const age = columns.findIndex((c) => c.key === 'age')
  const at = age < 0 ? columns.length : age
  return [...columns.slice(0, at), ...extra, ...columns.slice(at)]
}

export interface ViewColumnsOpts {
  columns: Column[]
  /** Kind of every row (undefined when rows mix kinds). */
  kind?: string
  mixedKinds: boolean
  showNamespace: boolean
  /** Fleet Tab: rows from several Contexts. */
  showContext?: boolean
  /** Metrics are available (CPU / Memory columns). */
  metrics: boolean
  /** Layout column keys to show, in order; empty = the kind's defaults. Name (and Context) always show. */
  visible?: string[]
}

/**
 * The columns a resource table shows, in order (before the width fit drops low-priority ones): the one
 * list the table renders, the sort picker offers and a view export copies.
 */
export function viewColumns(o: ViewColumnsOpts): TableColumn[] {
  const want = new Set(o.visible ?? [])
  const own = declaredColumns(o.columns, o.kind)
  const cols: TableColumn[] = []
  const add = (c: TableColumn, when: boolean | undefined) => {
    if (when && !own.some((x) => x.key === c.key)) cols.push(c)
  }
  add(NAME, !isEventTable(o.kind))
  add(CONTEXT, o.showContext)
  add(KIND, o.mixedKinds || want.has('kind'))
  add(NAMESPACE, o.showNamespace || want.has('namespace'))
  add(STATUS, wantsGenericStatus(o.kind, o.columns))
  cols.push(...own)
  add(AGE, !own.some((c) => c.type === ColumnType.AGE))
  add(CPU, o.metrics)
  add(MEM, o.metrics)
  if (!o.visible?.length) return cols
  const order = new Map(o.visible.map((k, i) => [k, i]))
  // A Layout's column choice is per kind, not per Tab: Name, and a fleet Tab's Context, always show.
  const always = (c: TableColumn) => c === NAME || c === CONTEXT
  const rank = (c: TableColumn) => order.get(c.key) ?? -1
  return cols.filter((c) => always(c) || order.has(c.key)).sort((a, b) => rank(a) - rank(b))
}

/** Every column a table of this kind can show, in default order (the column picker's list). */
export function availableColumns(kind: Kind | undefined, opts: { mixedKinds?: boolean; extra?: Column[] } = {}): TableColumn[] {
  return viewColumns({
    columns: withExtraColumns(kind?.columns ?? [], opts.extra),
    kind: kind?.kind,
    mixedKinds: !!opts.mixedKinds,
    showNamespace: kind?.namespaced !== false,
    metrics: !!kind && (isPod(kind) || sameKind(kind, NODE)),
  })
}

/**
 * The values of an HPA's `metrics` (`cpu 45%/80%, queue_depth 120/30` → `45%/80%, 120/30`), whose names
 * can be long. Undefined for a `metrics` column that is something else (a custom resource's).
 */
export function metricValues(text: string): string | undefined {
  const parts = text.split(', ').map((m) => /^\S+ (\S+\/\S+)$/.exec(m)?.[1])
  return parts.every((v) => v !== undefined) ? parts.join(', ') : undefined
}
