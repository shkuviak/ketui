import { describe, expect, it } from 'vitest'
import { bulkSummary, runBulk, type BulkItemState } from './bulk'

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('runBulk', () => {
  it('runs at most 4 at a time', async () => {
    let running = 0
    let peak = 0
    const items = Array.from({ length: 11 }, (_, i) => i)
    const res = await runBulk(items, async () => {
      running++
      peak = Math.max(peak, running)
      await tick(5)
      running--
    })
    expect(peak).toBe(4)
    expect(res.every((r) => r.ok)).toBe(true)
    expect(res.map((r) => r.item)).toEqual(items)
  })

  it('keeps going after failures and reports per item', async () => {
    const states: Array<[number, BulkItemState]> = []
    const res = await runBulk(
      ['a', 'b', 'c', 'd', 'e'],
      async (x) => {
        await tick(1)
        if (x === 'b' || x === 'd') throw new Error(`forbidden: cannot delete ${x}`)
      },
      { concurrency: 2, onItem: (i, s) => states.push([i, s]) },
    )
    expect(res.map((r) => r.ok)).toEqual([true, false, true, false, true])
    expect(res[1].error).toContain('forbidden')
    expect(states.filter(([, s]) => s === 'ok' || s === 'failed')).toHaveLength(5)
  })

  it('summarises successes and failures', async () => {
    expect(bulkSummary('Deleted', [{ item: 1, ok: true }, { item: 2, ok: true }])).toBe('Deleted 2')
    const s = bulkSummary('Deleted', [
      { item: 1, ok: true },
      { item: 2, ok: false, error: 'forbidden: user cannot delete pods' },
      { item: 3, ok: false, error: 'not found' },
    ])
    expect(s).toBe('Deleted 1 · 2 failed (forbidden: user cannot delete pods, +1 more)')
  })
})
