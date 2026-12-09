import { ColumnType, type Column, type Kind } from '@/gen/ketui/v1/types_pb'
import { isPod, NODE, sameKind } from '@/lib/k8s'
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

export interface ColumnChoice {
  key: string
  title: string
}

/** Every column a table of this kind can show, in default order (the column picker's list). */
export function availableColumns(kind: Kind | undefined, opts: { mixedKinds?: boolean } = {}): ColumnChoice[] {
  const columns = kind?.columns ?? []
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
