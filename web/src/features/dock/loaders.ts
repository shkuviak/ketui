import type { DockKind } from '@/store/tabs'

/**
 * Lazy chunks of the dock panes. The editor panes pull in Monaco (~3 MB) and
 * the graph pane pulls in React Flow + ELK, so they are fetched in browser idle
 * time after boot (see `prefetchHeavyPanes`) to make the first `y` / `e` / `g`
 * feel instant.
 */
export const dockLoaders = {
  logs: () => import('@/features/logs/LogsPane'),
  exec: () => import('@/features/terminal/TerminalPane'),
  debug: () => import('@/features/terminal/TerminalPane'),
  graph: () => import('@/features/graph/GraphPane'),
  yaml: () => import('@/features/editor/YamlPane'),
  describe: () => import('@/features/editor/DescribePane'),
  edit: () => import('@/features/editor/EditPane'),
  command: () => import('@/features/commands/CommandPane'),
} satisfies Record<DockKind, () => Promise<unknown>>

function whenIdle(fn: () => void, timeout: number) {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(fn, { timeout })
  else window.setTimeout(fn, Math.min(timeout, 1500))
}

let started = false

/** Prefetches the heavy dock chunks one by one during idle time (no-op after the first call). */
export function prefetchHeavyPanes() {
  if (started || import.meta.env.MODE === 'test') return
  started = true
  const queue = [dockLoaders.yaml, dockLoaders.edit, dockLoaders.graph]
  const next = () => {
    const load = queue.shift()
    if (!load) return
    whenIdle(() => {
      load().then(next, next)
    }, 4000)
  }
  // Leave the first paint and the initial watch streams alone for a moment.
  window.setTimeout(next, 1200)
}
