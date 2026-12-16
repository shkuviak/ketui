import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ColumnSchema, ColumnType, SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { viewColumns } from '@/features/table/columns'
import { viewMarkdown, type ViewSnapshot } from './viewMarkdown'

const now = new Date(2026, 11, 16, 14, 3)
const pod = (name: string, status: string, restarts: string, deleting = false): Summary =>
  create(SummarySchema, {
    ref: { name, namespace: 'payments', context: 'prod-eu', uid: name, kind: { kind: 'Pod' } },
    status,
    deleting,
    fields: { restarts, age: new Date(now.getTime() - 5 * 60_000).toISOString() },
  })
const columns = [
  create(ColumnSchema, { key: 'status', title: 'Status', type: ColumnType.STRING }),
  create(ColumnSchema, { key: 'restarts', title: 'Restarts', type: ColumnType.NUMBER }),
  create(ColumnSchema, { key: 'age', title: 'Age', type: ColumnType.AGE }),
]
const snap = (o: Partial<ViewSnapshot> = {}): ViewSnapshot => ({
  title: 'Pods',
  contexts: ['prod-eu'],
  namespaces: [],
  filter: '',
  columns: viewColumns({ columns, kind: 'Pod', mixedKinds: false, showNamespace: false, metrics: false }),
  rows: [pod('api-1', 'CrashLoopBackOff', '12'), pod('web|2', 'Running', '0', true)],
  ...o,
})

describe('viewMarkdown', () => {
  it('writes the title, the time and the table as shown', () => {
    const md = viewMarkdown(snap(), now)
    const lines = md.split('\n')
    expect(lines[0]).toBe('# Pods - prod-eu')
    expect(lines[1]).toMatch(/^# 2026-12-16 - 14:03 \(UTC[+-]\d\d:\d\d\)$/)
    expect(md).toContain('| Name | Status | Restarts | Age |\n|---|---|---:|---:|\n')
    expect(md).toContain('| api-1 | CrashLoopBackOff | 12 | 5m |')
    // Pipes are escaped; a deleting row reads Terminating, as in the table.
    expect(md).toContain('| web\\|2 | Terminating | 0 | 5m |')
  })

  it('names the scope: namespaces, filter, Selection, fleet Contexts', () => {
    const md = viewMarkdown(snap({ contexts: ['a', 'b'], namespaces: ['payments'], filter: 'api', shownOf: 7 }), now)
    expect(md.split('\n')[0]).toBe('# Pods - a, b')
    expect(md).toContain('Namespace: payments · Filter: `api` · Selection: 2 of 7')
  })

  it('says when there are no rows', () => {
    expect(viewMarkdown(snap({ rows: [] }), now)).toContain('_No rows._')
  })
})

describe('viewColumns', () => {
  it('follows a Layout column choice, Name first', () => {
    const ids = viewColumns({ columns, kind: 'Pod', mixedKinds: false, showNamespace: true, metrics: true, visible: ['restarts', 'namespace'] }).map((c) => c.id)
    expect(ids).toEqual(['name', 'f:restarts', 'namespace'])
  })
})
