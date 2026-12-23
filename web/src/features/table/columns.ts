import { ColumnType, type Column, type Kind, type Summary } from '@/gen/ketui/v1/types_pb'
import { formatBytes, formatCpu, isPod, NODE, sameKind } from '@/lib/k8s'
import { formatAge, parseTime, tsToMs } from '@/lib/time'
import { wantsGenericStatus } from './fit'

/**
 * Column keys as stored in a Layout (`LayoutPane.columns`, `LayoutSort.column`): `name`, `context`
 * (fleet Tabs), `kind`, `namespace`, `status`, the kind's Column keys, `age`, `cpu`, `mem`. Table column / sort ids
 * differ for kind columns (`f:<key>`) and the generic age (`created`).
 */
export function columnKeyOf(tableId: string): string {
  if (tableId.startsWith('f:')) return tableId.slice(2)
  if (tableId === 'created') return 'age'
  return tableId
}

/** Table sort id of a Layout column key, for a kind's columns. */
export function tableIdOf(key: string, columns: Column[]): string {
  if (['name', 'kind', 'namespace', 'context', 'cpu', 'mem'].includes(key)) return key
  if (columns.some((c) => c.key === key)) return `f:${key}`
  if (key === 'age') return 'created'
  return key
}

/** A kind's columns with those of a Relation, which come before the age. */
export function withExtraColumns(columns: Column[], extra: Column[] | undefined): Column[] {
  if (!extra?.length) return columns
  const age = columns.findIndex((c) => c.key === 'age')
  const at = age < 0 ? columns.length : age
  return [...columns.slice(0, at), ...extra, ...columns.slice(at)]
}

export interface ColumnChoice {
  key: string
  title: string
}

/** Every column a table of this kind can show, in default order (the column picker's list). */
export function availableColumns(kind: Kind | undefined, opts: { mixedKinds?: boolean; extra?: Column[] } = {}): ColumnChoice[] {
  const columns = withExtraColumns(kind?.columns ?? [], opts.extra)
  const isEvent = kind?.kind === 'Event'
  const out: ColumnChoice[] = []
  if (!isEvent) out.push({ key: 'name', title: 'Name' })
  if (opts.mixedKinds || !kind) out.push({ key: 'kind', title: 'Kind' })
  if (kind?.namespaced !== false) out.push({ key: 'namespace', title: 'Namespace' })
  if (wantsGenericStatus(kind?.kind ?? '', columns)) out.push({ key: 'status', title: 'Status' })
  for (const c of columns) if (c.key !== 'name' && c.key !== 'namespace') out.push({ key: c.key, title: c.title })
  if (!columns.some((c) => c.type === ColumnType.AGE)) out.push({ key: 'age', title: 'Age' })
  if (kind && (isPod(kind) || sameKind(kind, NODE))) out.push({ key: 'cpu', title: 'CPU' }, { key: 'mem', title: 'Memory' })
  return out
}

/** One column of a resource table, as shown (before the width fit drops low-priority ones). */
export interface ViewColumn {
  /** Table column id: `name`, `context`, `kind`, `namespace`, `status`, `f:<key>`, `created`, `cpu`, `mem`. */
  id: string
  title: string
  align?: 'right'
  /** The kind's Column, for `f:<key>` columns. */
  column?: Column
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
 * The columns a resource table shows, in order: the one list the table renders and a view export
 * copies, so both always agree.
 */
export function viewColumns(o: ViewColumnsOpts): ViewColumn[] {
  const isEvent = o.kind === 'Event'
  const want = new Set(o.visible ?? [])
  const cols: ViewColumn[] = []
  if (!isEvent) cols.push({ id: 'name', title: 'Name' })
  if (o.showContext) cols.push({ id: 'context', title: 'Context' })
  if (o.mixedKinds || want.has('kind')) cols.push({ id: 'kind', title: 'Kind' })
  if (o.showNamespace || want.has('namespace')) cols.push({ id: 'namespace', title: 'Namespace' })
  if (wantsGenericStatus(o.kind ?? '', o.columns)) cols.push({ id: 'status', title: 'Status' })
  for (const c of o.columns) {
    if (c.key === 'name' || c.key === 'namespace') continue
    const right = c.type === ColumnType.NUMBER || c.type === ColumnType.QUANTITY || c.type === ColumnType.AGE
    cols.push({ id: `f:${c.key}`, title: c.title, align: right ? 'right' : undefined, column: c })
  }
  if (!o.columns.some((c) => c.type === ColumnType.AGE)) cols.push({ id: 'created', title: 'Age', align: 'right' })
  if (o.metrics) cols.push({ id: 'cpu', title: 'CPU', align: 'right' }, { id: 'mem', title: 'Memory', align: 'right' })
  if (!o.visible?.length) return cols
  const order = new Map(o.visible.map((k, i) => [k, i]))
  // A Layout's column choice is per kind, not per Tab: Name, and a fleet Tab's Context, always show.
  const always = (c: ViewColumn) => c.id === 'name' || c.id === 'context'
  const rank = (c: ViewColumn) => order.get(columnKeyOf(c.id)) ?? (always(c) ? -1 : 1e9)
  return cols.filter((c) => always(c) || order.has(columnKeyOf(c.id))).sort((a, b) => rank(a) - rank(b))
}

/** A row's latest metric value (CPU millis / memory bytes), or undefined without metrics. */
export type MetricOf = (s: Summary, which: 'cpu' | 'mem') => number | undefined

/**
 * The values of an HPA's `metrics` (`cpu 45%/80%, queue_depth 120/30` → `45%/80%, 120/30`), whose names
 * can be long. Undefined for a `metrics` column that is something else (a custom resource's).
 */
export function metricValues(text: string): string | undefined {
  const parts = text.split(', ').map((m) => /^\S+ (\S+\/\S+)$/.exec(m)?.[1])
  return parts.every((v) => v !== undefined) ? parts.join(', ') : undefined
}

/** A cell's text as the table shows it (ages relative to `now`), with the names the table only shows on hover. */
export function cellText(col: ViewColumn, s: Summary, now: number, metric?: MetricOf): string {
  switch (col.id) {
    case 'name':
      return s.ref?.name ?? ''
    case 'context':
      return s.ref?.context ?? ''
    case 'kind':
      return s.ref?.kind?.kind ?? ''
    case 'namespace':
      return s.ref?.namespace ?? ''
    case 'status':
      return s.deleting ? 'Terminating' : s.status
    case 'created':
      return formatAge(tsToMs(s.created), now)
    case 'cpu':
    case 'mem': {
      const v = metric?.(s, col.id)
      if (v === undefined || v < 0) return ''
      return col.id === 'cpu' ? formatCpu(v) : formatBytes(v)
    }
  }
  const c = col.column
  if (!c) return ''
  const v = s.fields[c.key] ?? ''
  if (c.key === 'status') return s.deleting ? 'Terminating' : v || s.status
  if (c.type === ColumnType.AGE) return formatAge(parseTime(v), now)
  return v
}
