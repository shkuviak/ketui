import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ColumnSchema, ColumnType, SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { parseDuration } from '@/lib/time'
import { computeRows } from './rows'
import { matchesTerms, parseFilter, usesMetrics } from './filter'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const columns = [
  create(ColumnSchema, { key: 'ready', title: 'Ready', type: ColumnType.STRING }),
  create(ColumnSchema, { key: 'status', title: 'Status', type: ColumnType.STRING }),
  create(ColumnSchema, { key: 'restarts', title: 'Restarts', type: ColumnType.NUMBER }),
  create(ColumnSchema, { key: 'node', title: 'Node', type: ColumnType.STRING }),
  create(ColumnSchema, { key: 'age', title: 'Age', type: ColumnType.AGE }),
]
const pod = (name: string, status: string, restarts: number, node: string, ageH: number, labels: Record<string, string> = {}): Summary =>
  create(SummarySchema, {
    ref: { name, namespace: 'payments', context: 'prod', uid: name, kind: { kind: 'Pod' } },
    labels,
    fields: { ready: '1/1', status, restarts: String(restarts), node, age: new Date(NOW - ageH * 3600e3).toISOString() },
  })
const pods = [
  pod('api-1', 'Running', 0, 'worker-a', 2, { app: 'api' }),
  pod('api-2', 'CrashLoopBackOff', 40, 'worker-b', 30, { app: 'api' }),
  pod('ledger-0', 'Running', 4, 'worker-b', 200, { app: 'ledger' }),
]
const names = (filter: string, metric?: (s: Summary, w: 'cpu' | 'mem') => number) => {
  const pf = parseFilter(filter, columns)
  return pods.filter((s) => matchesTerms(s, pf, { columns, metric, now: NOW })).map((s) => s.ref!.name)
}

describe('column filters', () => {
  it('match a column by key or title, as a case-insensitive substring', () => {
    expect(names('status:crash')).toEqual(['api-2'])
    expect(names('Node:worker-b')).toEqual(['api-2', 'ledger-0'])
  })

  it('accept a unique prefix and the ns / ctx aliases', () => {
    expect(names('st:running')).toEqual(['api-1', 'ledger-0'])
    expect(names('ns:pay')).toHaveLength(3)
    expect(names('ctx:staging')).toEqual([])
  })

  it('= is exact, ! negates', () => {
    expect(names('node:=worker')).toEqual([])
    expect(names('status:!Running')).toEqual(['api-2'])
  })

  it('compare numbers and ages', () => {
    expect(names('restarts:>3')).toEqual(['api-2', 'ledger-0'])
    expect(names('restarts:<=0')).toEqual(['api-1'])
    expect(names('age:>1d')).toEqual(['api-2', 'ledger-0'])
    expect(names('age:<1h30m')).toEqual([])
  })

  it('compare a count that is changing by its current value', () => {
    const cols = [create(ColumnSchema, { key: 'replicas', title: 'Replicas', type: ColumnType.NUMBER })]
    const hpa = create(SummarySchema, { ref: { name: 'web' }, fields: { replicas: '4 → 6' } })
    const matches = (filter: string) => matchesTerms(hpa, parseFilter(filter, cols), { columns: cols, now: NOW })
    expect([matches('replicas:>3'), matches('replicas:>5')]).toEqual([true, false])
  })

  it('compare live metrics: CPU in cores or millicores, memory in bytes', () => {
    const metric = (s: Summary, w: 'cpu' | 'mem') => (w === 'cpu' ? (s.ref!.name === 'api-1' ? 450 : 20) : s.ref!.name === 'ledger-0' ? 2 * 1024 ** 3 : 1e8)
    expect(names('cpu:>200m', metric)).toEqual(['api-1'])
    expect(names('cpu:<0.1', metric)).toEqual(['api-2', 'ledger-0'])
    expect(names('mem:>1Gi', metric)).toEqual(['ledger-0'])
    expect(names('cpu:>0')).toEqual([]) // no metrics yet
    expect(usesMetrics(parseFilter('memory:>1Gi'))).toBe(true)
  })

  it('combine with each other and with the fuzzy name or label selector', () => {
    const rows = (f: string) => computeRows(pods, f, undefined, columns).map((s) => s.ref!.name)
    expect(rows('api status:running')).toEqual(['api-1'])
    expect(rows('app=api restarts:>1')).toEqual(['api-2'])
    expect(rows('node:worker-b restarts:<10')).toEqual(['ledger-0'])
  })

  it('an unknown column matches nothing and is reported; a term being typed is ignored', () => {
    expect(parseFilter('colour:red', columns).unknown).toEqual(['colour'])
    expect(names('colour:red')).toEqual([])
    expect(names('status:')).toHaveLength(3)
    expect(names('restarts:>')).toHaveLength(3)
  })

  it('leave the free text as before', () => {
    expect(parseFilter('api status:running', columns).text).toBe('api')
    expect(parseFilter('tier!=db', columns)).toEqual({ text: 'tier!=db', terms: [], unknown: [] })
  })
})

describe('parseDuration', () => {
  it('reads compact durations', () => {
    expect(parseDuration('90s')).toBe(90e3)
    expect(parseDuration('1h30m')).toBe(5400e3)
    expect(parseDuration('2d')).toBe(2 * 86400e3)
    expect(parseDuration('30')).toBe(30e3)
    expect(parseDuration('soon')).toBeNaN()
  })
})
