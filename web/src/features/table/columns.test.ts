import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ColumnSchema, ColumnType, SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { availableColumns, metricValues, viewColumns } from './columns'
import { computeRows } from './rows'

const T = ColumnType
const col = (key: string, type = T.STRING) => create(ColumnSchema, { key, title: key, type })
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

// Each column with two rows, the lower one first: what a cell shows is what `column:value` finds, and what sorts.
const CASES: Array<{ key: string; type?: ColumnType; low: Partial<Summary>; high: Partial<Summary>; shown: string; over?: string }> = [
  { key: 'name', low: {}, high: {}, shown: 'b' },
  { key: 'namespace', low: {}, high: {}, shown: 'ns-b' },
  { key: 'context', low: {}, high: {}, shown: 'ctx-b' },
  { key: 'kind', low: {}, high: {}, shown: 'KindB' },
  { key: 'status', low: { status: 'Running' }, high: { status: 'Running', deleting: true }, shown: 'Terminating' },
  { key: 'status', type: T.STRING, low: { fields: { status: 'Running' } }, high: { fields: { status: 'Running' }, deleting: true }, shown: 'Terminating' },
  { key: 'age', type: T.AGE, low: { fields: { age: ago(5) } }, high: { fields: { age: ago(300) } }, shown: '5h', over: '1h' },
  { key: 'last_seen', type: T.AGE, low: { fields: { last_seen: ago(5) } }, high: { fields: { last_seen: ago(300) } }, shown: '5h', over: '1h' },
  { key: 'restarts', type: T.NUMBER, low: { fields: { restarts: '9' } }, high: { fields: { restarts: '10' } }, shown: '10', over: '9' },
  { key: 'capacity', type: T.QUANTITY, low: { fields: { capacity: '900Mi' } }, high: { fields: { capacity: '2Gi' } }, shown: '2Gi', over: '1Gi' },
  { key: 'ready', type: T.STRING, low: { fields: { ready: '1/3' } }, high: { fields: { ready: '1/2' } }, shown: '1/2' },
  { key: 'cpu', low: {}, high: {}, shown: '250m', over: '200m' },
  { key: 'mem', low: {}, high: {}, shown: '2.0Gi', over: '1Gi' },
]

describe('a column: what is shown is what filters and sorts', () => {
  it.each(CASES.map((c) => [`${c.key}${c.type === undefined ? '' : ' (declared)'}`, c] as const))('%s', (_, c) => {
    const row = (id: 'a' | 'b', o: Partial<Summary>) =>
      create(SummarySchema, { ref: { name: id, namespace: `ns-${id}`, context: `ctx-${id}`, uid: id, kind: { kind: `Kind${id.toUpperCase()}` } }, status: '', ...o, fields: o.fields ?? {} } as Parameters<typeof create<typeof SummarySchema>>[1])
    const [low, high] = [row('a', c.low), row('b', c.high)]
    const metric = (s: Summary, which: 'cpu' | 'mem') => (which === 'cpu' ? 1 : 2 ** 30 / 125) * (s === low ? 100 : 250)
    const columns = c.type === undefined ? [] : [col(c.key, c.type)]
    const shown = viewColumns({ columns, mixedKinds: true, showNamespace: true, showContext: true, metrics: true }).find((x) => x.key === c.key)!
    expect(shown.text(high, { now: Date.now(), metric })).toBe(c.shown)
    const rows = (filter: string, desc = false) => computeRows([low, high], filter, { id: c.key, desc }, columns, metric)
    expect(rows(`${c.key}:=${c.shown}`)).toEqual([high])
    if (c.over) expect(rows(`${c.key}:>${c.over}`)).toEqual([high])
    expect(rows('')).toEqual([low, high])
    expect(rows('', true)).toEqual([high, low])
  })

  it('each key once, whatever a custom resource declares', () => {
    const columns = ['name', 'context', 'kind', 'status', 'cpu'].map((k) => col(k))
    const keys = viewColumns({ columns, mixedKinds: true, showNamespace: true, showContext: true, metrics: true }).map((c) => c.key)
    expect(keys).toEqual(['name', 'context', 'namespace', 'kind', 'status', 'cpu', 'age', 'mem'])
  })

  it('the column picker offers what the table can show', () => {
    expect(availableColumns(undefined, { mixedKinds: true }).map((c) => c.key)).toEqual(['name', 'kind', 'namespace', 'status', 'age'])
  })
})

describe('metricValues', () => {
  it('leaves the names out', () => {
    expect(metricValues('cpu 45%/80%')).toBe('45%/80%')
    expect(metricValues('cpu[app] ?/80%, rabbitmq_queue_messages_ready 33.3/100')).toBe('?/80%, 33.3/100')
  })

  it("isn't for another kind's `metrics`, or none", () => {
    expect(metricValues('enabled')).toBeUndefined()
    expect(metricValues('cpu 45%/80%, on')).toBeUndefined()
    expect(metricValues('')).toBeUndefined()
  })
})
