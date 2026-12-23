import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ColumnSchema, ColumnType, SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { computeRows, matchesFilter } from './rows'

const pod = (name: string, ns: string, labels: Record<string, string>, restarts: string, age: string): Summary =>
  create(SummarySchema, { ref: { name, namespace: ns, uid: name, kind: { kind: 'Pod' } }, labels, fields: { restarts, age } })

const items = [
  pod('api-7f9c-x2', 'payments', { app: 'api' }, '0', '2025-01-01T00:00:00Z'),
  pod('api-7f9c-k1', 'payments', { app: 'api' }, '12', '2025-01-03T00:00:00Z'),
  pod('worker-1', 'payments', { app: 'worker', tier: 'bg' }, '3', '2025-01-02T00:00:00Z'),
  pod('web-10', 'checkout', { app: 'web' }, '1', '2025-01-04T00:00:00Z'),
  pod('web-9', 'checkout', { app: 'web' }, '1', '2025-01-05T00:00:00Z'),
]
const columns = [
  create(ColumnSchema, { key: 'restarts', title: 'Restarts', type: ColumnType.NUMBER }),
  create(ColumnSchema, { key: 'age', title: 'Age', type: ColumnType.AGE }),
]
const names = (r: Summary[]) => r.map((s) => s.ref?.name)

describe('filter', () => {
  it('fuzzy-matches names', () => {
    expect(matchesFilter(items[0], 'a7x')).toBe(true)
    expect(matchesFilter(items[0], 'zz')).toBe(false)
  })
  it('supports label selectors', () => {
    expect(names(computeRows(items, 'app=api', undefined, columns))).toEqual(['api-7f9c-k1', 'api-7f9c-x2'])
    expect(names(computeRows(items, 'app!=api,tier', undefined, columns))).toEqual(['worker-1'])
  })
})

describe('sort', () => {
  it('sorts names naturally by default', () => {
    expect(names(computeRows(items, 'web', undefined, columns))).toEqual(['web-9', 'web-10'])
  })
  it('sorts numbers numerically, descending', () => {
    expect(names(computeRows(items, '', { id: 'f:restarts', desc: true }, columns))[0]).toBe('api-7f9c-k1')
  })
  it('sorts a count that is changing by its current value', () => {
    const cols = [create(ColumnSchema, { key: 'replicas', title: 'Replicas', type: ColumnType.NUMBER })]
    const hpas = ['10', '4 → 6', '5'].map((replicas, i) => create(SummarySchema, { ref: { name: `hpa-${i}`, uid: `${i}` }, fields: { replicas } }))
    expect(names(computeRows(hpas, '', { id: 'f:replicas', desc: false }, cols))).toEqual(['hpa-1', 'hpa-2', 'hpa-0'])
  })
  it('sorts age youngest first ascending', () => {
    expect(names(computeRows(items, '', { id: 'f:age', desc: false }, columns))[0]).toBe('web-9')
  })
})
