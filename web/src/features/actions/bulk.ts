import { errorMessage } from '@/api/errors'

export const BULK_CONCURRENCY = 4

export interface BulkResult<T> {
  item: T
  ok: boolean
  error?: string
}

export type BulkItemState = 'pending' | 'running' | 'ok' | 'failed'

/**
 * Runs `fn` over `items`, at most `concurrency` at a time. A failure never
 * aborts the rest. Results come back in input order; `onItem` reports each
 * item's state as it changes (progress UI).
 */
export async function runBulk<T>(
  items: readonly T[],
  fn: (item: T) => Promise<unknown>,
  opts: { concurrency?: number; onItem?: (index: number, state: BulkItemState, error?: string) => void; signal?: AbortSignal } = {},
): Promise<BulkResult<T>[]> {
  const limit = Math.max(1, opts.concurrency ?? BULK_CONCURRENCY)
  const results: BulkResult<T>[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      const item = items[i]
      if (opts.signal?.aborted) {
        results[i] = { item, ok: false, error: 'cancelled' }
        opts.onItem?.(i, 'failed', 'cancelled')
        continue
      }
      opts.onItem?.(i, 'running')
      try {
        await fn(item)
        results[i] = { item, ok: true }
        opts.onItem?.(i, 'ok')
      } catch (e) {
        const error = errorMessage(e)
        results[i] = { item, ok: false, error }
        opts.onItem?.(i, 'failed', error)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** Shortens an error to its first clause for the summary line ("forbidden: …"). */
function shortError(e: string, max = 48): string {
  const one = e.split('\n')[0]
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one
}

/**
 * Summary line of a bulk run, e.g. "Deleted 5 · 1 failed (forbidden: …)".
 * `done` is the past-tense verb ("Deleted", "Restarted", "Scaled").
 */
export function bulkSummary(done: string, results: readonly BulkResult<unknown>[], suffix = ''): string {
  const ok = results.filter((r) => r.ok).length
  const failed = results.filter((r) => !r.ok)
  let text = `${done} ${ok}${suffix}`
  if (failed.length) {
    const reasons = [...new Set(failed.map((f) => shortError(f.error ?? 'error')))]
    text += ` · ${failed.length} failed (${reasons[0]}${reasons.length > 1 ? `, +${reasons.length - 1} more` : ''})`
  }
  return text
}
