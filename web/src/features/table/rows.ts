import { ColumnType, type Column, type Summary } from '@/gen/ketui/v1/types_pb'
import { fuzzyScore } from '@/lib/fuzzy'
import { healthName, healthRank, matchLabelSelector, parseQuantity } from '@/lib/k8s'
import { parseTime, tsToMs } from '@/lib/time'
import type { SortSpec } from '@/store/tabs'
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

export type SortValue = string | number

export function sortValue(s: Summary, id: string, columns: Column[], metric?: (s: Summary, which: 'cpu' | 'mem') => number): SortValue {
  switch (id) {
    case 'name':
      return s.ref?.name ?? ''
    case 'namespace':
      return s.ref?.namespace ?? ''
    case 'context':
      return s.ref?.context ?? ''
    case 'kind':
      return s.ref?.kind?.kind ?? ''
    case 'health':
      return healthRank[healthName(s.health)]
    case 'status':
      return s.status
    case 'created':
      return tsToMs(s.created)
    case 'cpu':
    case 'mem':
      return metric ? metric(s, id) : -1
  }
  if (id.startsWith('f:')) {
    const key = id.slice(2)
    const col = columns.find((c) => c.key === key)
    const v = s.fields[key] ?? ''
    switch (col?.type) {
      case ColumnType.AGE:
        // Older = larger age; sort by timestamp inverted so "asc" means youngest first like kubectl.
        return -parseTime(v)
      case ColumnType.NUMBER: {
        const n = parseFloat(v)
        return Number.isNaN(n) ? -Infinity : n
      }
      case ColumnType.QUANTITY: {
        const n = parseQuantity(v)
        return Number.isNaN(n) ? -Infinity : n
      }
      default:
        if (key === 'ready' && /^\d+\/\d+$/.test(v)) {
          const [a, b] = v.split('/').map(Number)
          return b ? a / b : 1
        }
        return v
    }
  }
  return ''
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
  metric?: (s: Summary, which: 'cpu' | 'mem') => number,
): Summary[] {
  const out: Summary[] = []
  const pf = parseFilter(filter, columns)
  const now = Date.now()
  for (const s of items) if (matchesFilter(s, pf.text) && matchesTerms(s, pf, { columns, metric, now })) out.push(s)
  const id = sort?.id ?? 'name'
  const dir = sort?.desc ? -1 : 1
  if (id === 'name' || id === 'namespace') {
    out.sort((a, b) => {
      const r = id === 'name' ? collator.compare(a.ref?.name ?? '', b.ref?.name ?? '') || byPlace(a, b) : byPlace(a, b)
      return r * dir
    })
    return out
  }
  const keyed = out.map((s) => ({ s, v: sortValue(s, id, columns, metric) }))
  keyed.sort((a, b) => cmp(a.v, b.v) * dir || byPlace(a.s, b.s))
  return keyed.map((k) => k.s)
}

/** Default sort per kind: events newest first, everything else by name. */
export function defaultSort(kind: string, columns: Column[]): SortSpec {
  if (kind === 'Event') {
    const ls = columns.find((c) => c.key === 'lastSeen' || c.key === 'last_seen' || c.key === 'lastseen')
    if (ls) return { id: `f:${ls.key}`, desc: false }
    return { id: 'created', desc: true }
  }
  return { id: 'name', desc: false }
}
