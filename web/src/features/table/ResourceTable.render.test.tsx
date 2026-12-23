import { describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import { SummarySchema } from '@/gen/ketui/v1/types_pb'
import type { MetricsView } from '@/store/metrics'
import { ResourceTable } from './ResourceTable'
import { viewColumns } from './columns'
import { rowId } from './selection'

// Every row's name cell renders one HealthDot: counting them counts row renders.
const dots = vi.hoisted(() => ({ n: 0 }))
vi.mock('@/components/HealthDot', () => ({
  HealthDot: () => {
    dots.n++
    return null
  },
}))

const rows = Array.from({ length: 2000 }, (_, i) =>
  create(SummarySchema, { ref: { context: 'c', name: `api-${i}`, namespace: 'ns', uid: `u${i}`, kind: { group: '', version: 'v1', kind: 'Pod' } }, status: 'Running' }),
)
const sort = { id: 'name', desc: false }
const scope: string[] = []
const columns = viewColumns({ columns: [], kind: 'Pod', mixedKinds: false, showNamespace: true, metrics: true })
const view = (version: number): MetricsView => ({ status: 'available', version, series: () => undefined })

function table(selected: number, metrics: { view: MetricsView; nodes: boolean }) {
  // Handlers are new on every render, like the real parent's.
  return (
    <ResourceTable
      rows={rows}
      columns={columns}
      kind="Pod"
      scope={scope}
      selectedKey={rowId(rows[selected])}
      focused
      sort={sort}
      onSort={() => {}}
      onRowClick={() => {}}
      onRowActivate={() => {}}
      changedAt={() => undefined}
      metrics={metrics}
      filter=""
    />
  )
}

describe('ResourceTable rendering cost', () => {
  it('a cursor move re-renders only the two rows whose selection changed', () => {
    const metrics = { view: view(1), nodes: false }
    const h = render(table(0, metrics))
    expect(dots.n).toBeGreaterThan(10) // the visible rows
    dots.n = 0
    h.rerender(table(1, metrics))
    expect(dots.n).toBe(2)
  })

  it('new metrics refresh the metric cells without re-rendering rows', () => {
    const h = render(table(0, { view: view(1), nodes: false }))
    dots.n = 0
    h.rerender(table(0, { view: view(2), nodes: false }))
    expect(dots.n).toBe(0)
  })

  it('the age clock refreshes age cells without re-rendering rows', () => {
    vi.useFakeTimers()
    try {
      render(table(0, { view: view(1), nodes: false }))
      dots.n = 0
      act(() => vi.advanceTimersByTime(5000))
      expect(dots.n).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
