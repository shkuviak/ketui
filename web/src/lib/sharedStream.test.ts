import { afterEach, describe, expect, it, vi } from 'vitest'
import { reconnecting, StreamCache } from './sharedStream'

class Fake {
  started = 0
  stopped = 0
  start() {
    this.started++
  }
  stop() {
    this.stopped++
  }
}

afterEach(() => vi.useRealTimers())

describe('StreamCache', () => {
  it('shares one stream per key, stops it once its last user has been gone for the linger time', () => {
    vi.useFakeTimers()
    const cache = new StreamCache<Fake>(1000)
    const a = cache.acquire('k', () => new Fake())
    const b = cache.acquire('k', () => new Fake())
    expect(b.stream).toBe(a.stream)
    expect(a.stream.started).toBe(1)
    a.release()
    a.release() // twice: counted once
    b.release()
    vi.advanceTimersByTime(999)
    expect(a.stream.stopped).toBe(0)
    // Back within the linger time: the same stream, not stopped.
    const c = cache.acquire('k', () => new Fake())
    expect(c.stream).toBe(a.stream)
    c.release()
    vi.advanceTimersByTime(1000)
    expect(a.stream.stopped).toBe(1)
    expect(cache.streams()).toEqual([])
    expect(cache.acquire('k', () => new Fake()).stream).not.toBe(a.stream)
  })
})

describe('reconnecting', () => {
  it('reads again after an error, waiting the delay onError asks for', async () => {
    vi.useFakeTimers()
    const ac = new AbortController()
    let reads = 0
    const done = reconnecting(ac.signal, {
      read: async () => {
        reads++
        if (reads === 2) ac.abort()
        throw new Error('down')
      },
      onError: () => 5000,
    })
    await vi.advanceTimersByTimeAsync(4999)
    expect(reads).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(reads).toBe(2)
    await done
  })
})
