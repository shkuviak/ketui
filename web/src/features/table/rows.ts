import type { Column, Summary } from '@/gen/ketui/v1/types_pb'
import { fuzzyScore } from '@/lib/fuzzy'
import { healthName, healthRank, matchLabelSelector } from '@/lib/k8s'
import type { SortSpec } from '@/store/tabs'
import { allColumns, type MetricOf, type SortValue } from './columns'
import { isEventTable } from './fit'
import { matchesTerms, parseFilter } from './filter'

/** Is the filter a label selector (`app=api`, `tier!=db`) rather than a fuzzy name? */
export function isLabelFilter(f: string): boolean {
  return /[=!]/.test(f)
}

export function matchesFilter(s: Summary, filter: string): boolean {
  const f = filter.trim()
  if (!f) return true
  if (isLabelFilter(f)) return matchLabelSelector(s.labels, f)
  const name = s.ref?.name ?? ''
  if (fuzzyScore(f, name) >= 0) return true
  // "ns/name" style queries; "context/ns/name" too, for fleet Tabs.
  if (f.includes('/')) return fuzzyScore(f, `${s.ref?.namespace}/${name}`) >= 0 || fuzzyScore(f, `${s.ref?.context}/${s.ref?.namespace}/${name}`) >= 0
  return false
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function cmp(a: SortValue, b: SortValue): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return collator.compare(String(a), String(b))
}

/** Tie-break of every sort: namespace, name, then Context (fleet Tabs), so rows stay put while updating live. */
function byPlace(a: Summary, b: Summary): number {
  return (
    collator.compare(a.ref?.namespace ?? '', b.ref?.namespace ?? '') ||
    collator.compare(a.ref?.name ?? '', b.ref?.name ?? '') ||
    collator.compare(a.ref?.context ?? '', b.ref?.context ?? '')
  )
}

/** Filters (name, labels and `column:value` terms, see filter.ts) and sorts a feed's items (see `byPlace` for ties). */
export function computeRows(
  items: Iterable<Summary>,
  filter: string,
  sort: SortSpec | undefined,
  columns: Column[],
  metric?: MetricOf,
): Summary[] {
  const out: Summary[] = []
  const pf = parseFilter(filter, columns)
  const env = { now: Date.now(), metric }
  for (const s of items) if (matchesFilter(s, pf.text) && matchesTerms(s, pf, env)) out.push(s)
  const id = sort?.id ?? 'name'
  const dir = sort?.desc ? -1 : 1
  if (id === 'name' || id === 'namespace') {
    out.sort((a, b) => {
      const r = id === 'name' ? collator.compare(a.ref?.name ?? '', b.ref?.name ?? '') || byPlace(a, b) : byPlace(a, b)
      return r * dir
    })
    return out
  }
  const value = id === 'health' ? (s: Summary) => healthRank[healthName(s.health)] : allColumns(columns).find((c) => c.key === id)?.sort
  const keyed = out.map((s) => ({ s, v: value?.(s, env) ?? '' }))
  keyed.sort((a, b) => cmp(a.v, b.v) * dir || byPlace(a.s, b.s))
  return keyed.map((k) => k.s)
}

/** Default sort per kind: events newest first, everything else by name. */
export function defaultSort(kind: string, columns: Column[]): SortSpec {
  if (isEventTable(kind)) return { id: columns.some((c) => c.key === 'last_seen') ? 'last_seen' : 'age', desc: false }
  return { id: 'name', desc: false }
}
