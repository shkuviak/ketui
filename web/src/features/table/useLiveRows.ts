import { useEffect, useMemo, useRef, useState, type DependencyList } from 'react'

/** A recompute below this is cheap: live changes apply at once. */
export const SLOW_ROWS_MS = 8
/** Above it, live changes apply at most every `cost × LIVE_RATIO` ms… */
const LIVE_RATIO = 10
/** …and at least once a second. */
const MAX_INTERVAL_MS = 1000

/**
 * Rows derived from live feeds (sorted, filtered). `live` is a counter that grows with every feed
 * change; `deps` are the user's inputs (filter, sort, columns).
 *
 * While computing is cheap, every live change recomputes at once. When it gets costly, which is
 * what a large fleet Tab with churning pods does, live changes are applied at most every ~10× the
 * cost, so sorting tens of thousands of rows can't take more than ~10% of the main thread. Changes
 * of `deps` always apply at once.
 */
export function useLiveRows<T>(compute: () => T, live: number, deps: DependencyList): T {
  // Throttle interval in ms; 0 = live.
  const [interval, setInterval_] = useState(0)
  const [applied, setApplied] = useState(live)
  const cost = useRef(0)
  const computedAt = useRef(0)
  const effective = interval ? applied : live

  const rows = useMemo(() => {
    const t0 = performance.now()
    const r = compute()
    computedAt.current = performance.now()
    cost.current = computedAt.current - t0
    return r
    // `compute` reads the inputs listed in `deps`; `effective` stands for the live data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effective, ...deps])

  // Follow the cost: start or stop throttling (hysteresis: stop below half the threshold).
  useEffect(() => {
    const c = cost.current
    if (!interval && c > SLOW_ROWS_MS) {
      setApplied(live)
      setInterval_(Math.min(MAX_INTERVAL_MS, c * LIVE_RATIO))
    } else if (interval && c < SLOW_ROWS_MS / 2) {
      setInterval_(0)
    } else if (interval && Math.abs(c * LIVE_RATIO - interval) > interval / 2) {
      setInterval_(Math.min(MAX_INTERVAL_MS, c * LIVE_RATIO))
    }
  }, [rows, interval, live])

  // Throttled: apply the latest live change once the interval since the last compute has passed.
  useEffect(() => {
    if (!interval || applied === live) return
    const t = setTimeout(() => setApplied(live), Math.max(0, computedAt.current + interval - performance.now()))
    return () => clearTimeout(t)
  }, [interval, live, applied])

  return rows
}
