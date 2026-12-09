import { useSyncExternalStore } from 'react'

/** How often relative times ("3m", "2h") refresh. */
export const AGE_TICK_MS = 5000

/**
 * One shared clock for every relative-time cell. A cell that reads it re-renders on its own each
 * tick; a table must not take the time as a dependency of its rows or columns, which would
 * re-render every row (and rebuild react-table's row model) every tick.
 */
const clock = (() => {
  let now = Date.now()
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | undefined
  return {
    subscribe(fn: () => void) {
      listeners.add(fn)
      timer ??= setInterval(() => {
        now = Date.now()
        listeners.forEach((l) => l())
      }, AGE_TICK_MS)
      return () => {
        listeners.delete(fn)
        if (!listeners.size && timer) {
          clearInterval(timer)
          timer = undefined
        }
      }
    },
    now: () => now,
  }
})()

/** The current time, refreshed every `AGE_TICK_MS` (never older than one tick). */
export function useAgeClock(): number {
  const now = useSyncExternalStore(clock.subscribe, clock.now)
  return Math.max(now, Date.now() - AGE_TICK_MS)
}
