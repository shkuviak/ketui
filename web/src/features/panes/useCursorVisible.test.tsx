import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import { SummarySchema } from '@/gen/ketui/v1/types_pb'
import { ResourceTable, ROW_HEIGHT } from '@/features/table/ResourceTable'
import { viewColumns } from '@/features/table/columns'
import { rowId } from '@/features/table/selection'

const HEADER = 26
const rows = Array.from({ length: 100 }, (_, i) => create(SummarySchema, { ref: { context: 'c', name: `p-${i}`, uid: `u${i}`, kind: { version: 'v1', kind: 'Pod' } } }))
const columns = viewColumns({ columns: [], kind: 'Pod', mixedKinds: false, showNamespace: false, metrics: false })
const scope: string[] = []
const noop = () => undefined
const table = (cursor: number) => (
  <ResourceTable rows={rows} columns={columns} kind="Pod" scope={scope} selectedKey={rowId(rows[cursor])} focused sort={{ id: 'name', desc: false }} onSort={noop} onRowClick={noop} onRowActivate={noop} changedAt={noop} filter="" />
)

let height = 0
const observers = new Set<() => void>()
const resize = (h: number) =>
  act(() => {
    height = h
    observers.forEach((f) => f())
  })
const grid = () => document.querySelector<HTMLElement>('[role=grid]')!

/** The rows wholly in view: below the sticky header, above the bottom edge. */
function inView(): [first: number, last: number] {
  const top = grid().scrollTop
  return [Math.ceil(top / ROW_HEIGHT), Math.floor((top + height - HEADER) / ROW_HEIGHT) - 1]
}

describe('the cursor row stays in view', () => {
  beforeEach(() => {
    height = HEADER + 10 * ROW_HEIGHT
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private f: () => void
        constructor(cb: ResizeObserverCallback) {
          this.f = () => cb([{ contentRect: { width: 1200, height }, target: grid() } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
        }
        observe() {
          observers.add(this.f)
        }
        unobserve() {}
        disconnect() {
          observers.delete(this.f)
        }
      },
    )
  })
  afterEach(() => {
    cleanup()
    observers.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('scrolls as soon as the cursor passes the last visible row, and the first one', () => {
    const h = render(table(9))
    expect(inView()).toEqual([0, 9])
    h.rerender(table(10))
    expect(inView()).toEqual([1, 10])
    h.rerender(table(99))
    expect(inView()).toEqual([90, 99])
    h.rerender(table(90))
    expect(inView()).toEqual([90, 99])
    h.rerender(table(89))
    expect(inView()).toEqual([89, 98])
  })

  it('follows when a panel takes part of the height', () => {
    render(table(9))
    resize(HEADER + 4 * ROW_HEIGHT)
    expect(inView()).toEqual([6, 9])
  })

  it('is back in view after the list had no room (a hidden Tab, a maximised dock)', () => {
    const h = render(table(50))
    resize(0)
    h.rerender(table(70))
    resize(HEADER + 10 * ROW_HEIGHT)
    const [first, last] = inView()
    expect(first <= 70 && 70 <= last).toBe(true)
  })

  it('leaves the list where the user scrolled it when the height changes', () => {
    render(table(9))
    grid().scrollTop = 50 * ROW_HEIGHT
    resize(HEADER + 4 * ROW_HEIGHT)
    expect(grid().scrollTop).toBe(50 * ROW_HEIGHT)
  })
})
