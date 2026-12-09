import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { LIVE_DEBOUNCE_MS, useReloadOnChange } from './live'

describe('useReloadOnChange', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const run = (live: string | undefined, loaded: string | undefined, enabled = true) => {
    const reload = vi.fn()
    const h = renderHook((p: { live?: string; loaded?: string; enabled: boolean }) => useReloadOnChange(p.live, p.loaded, reload, p.enabled), {
      initialProps: { live, loaded, enabled },
    })
    return { reload, h }
  }

  it('reloads once, debounced, when the live revision moves on', () => {
    const { reload, h } = run('5', '5')
    h.rerender({ live: '6', loaded: '5', enabled: true })
    h.rerender({ live: '7', loaded: '5', enabled: true }) // a burst restarts the debounce
    vi.advanceTimersByTime(LIVE_DEBOUNCE_MS - 1)
    expect(reload).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(reload).toHaveBeenCalledTimes(1)
    h.rerender({ live: '7', loaded: '7', enabled: true })
    vi.advanceTimersByTime(LIVE_DEBOUNCE_MS * 2)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('does nothing before the first load, without a live revision, or when disabled (deleted)', () => {
    for (const [live, loaded, enabled] of [
      ['6', undefined, true],
      [undefined, '5', true],
      ['6', '5', false],
    ] as const) {
      const { reload } = run(live, loaded, enabled)
      vi.advanceTimersByTime(LIVE_DEBOUNCE_MS * 2)
      expect(reload).not.toHaveBeenCalled()
    }
  })
})
