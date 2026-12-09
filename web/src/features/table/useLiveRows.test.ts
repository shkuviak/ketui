import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useLiveRows } from './useLiveRows'

let clock = 0
let cost = 1
let computes = 0
beforeEach(() => {
  vi.useFakeTimers()
  clock = 0
  computes = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// "Rows" = the live counter and filter they were computed from; computing takes `cost` ms.
const compute = (live: number, filter: string) => () => {
  computes++
  clock += cost
  return `${filter}@${live}`
}
const setup = () =>
  renderHook(({ live, filter }) => useLiveRows(compute(live, filter), live, [filter]), { initialProps: { live: 0, filter: '' } })

describe('useLiveRows', () => {
  it('cheap rows follow every live change', () => {
    cost = 1
    const h = setup()
    for (let v = 1; v <= 5; v++) h.rerender({ live: v, filter: '' })
    expect(h.result.current).toBe('@5')
    expect(computes).toBe(6)
  })

  it('costly rows apply live changes at a bounded rate, user inputs at once', () => {
    cost = 30 // → at most every 300ms
    const h = setup()
    computes = 0
    for (let v = 1; v <= 10; v++) h.rerender({ live: v, filter: '' })
    expect(computes).toBeLessThanOrEqual(1)
    act(() => {
      clock += 300
      vi.advanceTimersByTime(300)
    })
    expect(h.result.current).toBe('@10')
    const before = computes
    h.rerender({ live: 11, filter: 'api' }) // a new filter applies right away
    expect(computes).toBe(before + 1)
    expect(h.result.current.startsWith('api@')).toBe(true)
  })

  it('goes live again once computing is cheap', () => {
    cost = 30
    const h = setup()
    cost = 1
    h.rerender({ live: 1, filter: 'x' }) // cheap compute (user input) ends throttling
    h.rerender({ live: 2, filter: 'x' })
    h.rerender({ live: 3, filter: 'x' })
    expect(h.result.current).toBe('x@3')
  })
})
