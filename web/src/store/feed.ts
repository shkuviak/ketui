import { useEffect, useState, useSyncExternalStore } from 'react'
import { Code } from '@connectrpc/connect'
import type { WatchRequest } from '@/gen/ketui/v1/services_pb'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { backoffDelay, errorCode, errorMessage, isAbort, sleep } from '@/api/errors'
import { feedReduce, initialFeedState, type FeedAction, type FeedState } from './feedReducer'

const raf: (cb: () => void) => void =
  typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 16)

/**
 * One Watch stream with its store. Reconnects with backoff; notifies
 * subscribers at most once per animation frame.
 */
export class WatchFeed {
  state: FeedState = initialFeedState()
  private listeners = new Set<() => void>()
  private abort: AbortController | null = null
  private scheduled = false
  private stopped = true
  readonly key: string
  private readonly request: WatchRequest

  constructor(key: string, request: WatchRequest) {
    this.key = key
    this.request = request
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getVersion = () => this.state.version

  dispatch(action: FeedAction) {
    feedReduce(this.state, action)
    this.schedule()
  }

  private schedule() {
    if (this.scheduled) return
    this.scheduled = true
    raf(() => {
      this.scheduled = false
      for (const l of this.listeners) l()
    })
  }

  start() {
    if (!this.stopped) return
    this.stopped = false
    this.abort = new AbortController()
    void this.run(this.abort.signal)
  }

  stop() {
    this.stopped = true
    this.abort?.abort()
    this.abort = null
  }

  /** Forces a fresh stream (e.g. after the Backend came back). */
  restart() {
    this.stop()
    this.start()
  }

  private async run(signal: AbortSignal) {
    let attempt = 0
    while (!signal.aborted) {
      try {
        this.dispatch({ type: 'stream-start' })
        for await (const ev of api().resources.watch(this.request, { signal })) {
          this.dispatch({ type: 'event', event: ev, now: Date.now() })
          attempt = 0
        }
        if (signal.aborted) return
        this.dispatch({ type: 'dropped' })
      } catch (e) {
        if (signal.aborted || isAbort(e)) return
        const code = errorCode(e)
        if (code === Code.PermissionDenied) this.dispatch({ type: 'error', status: 'forbidden', message: errorMessage(e) })
        else if (code === Code.Unauthenticated) this.dispatch({ type: 'error', status: 'auth', message: errorMessage(e) })
        else if (code === Code.NotFound) this.dispatch({ type: 'error', status: 'notfound', message: errorMessage(e) })
        else this.dispatch({ type: 'dropped', message: errorMessage(e) })
      }
      await sleep(backoffDelay(attempt++), signal)
    }
  }
}

// ---------- ref-counted cache, so switching back is instant ----------

interface Entry {
  feed: WatchFeed
  refs: number
  timer?: ReturnType<typeof setTimeout>
}

const cache = new Map<string, Entry>()

export function acquireFeed(key: string, make: () => WatchRequest, lingerMs = 20_000): { feed: WatchFeed; release: () => void } {
  let e = cache.get(key)
  if (!e) {
    e = { feed: new WatchFeed(key, make()), refs: 0 }
    cache.set(key, e)
    e.feed.start()
  }
  if (e.timer) {
    clearTimeout(e.timer)
    e.timer = undefined
  }
  e.refs++
  const entry = e
  let released = false
  return {
    feed: entry.feed,
    release: () => {
      if (released) return
      released = true
      entry.refs--
      if (entry.refs <= 0) {
        entry.timer = setTimeout(() => {
          if (entry.refs <= 0) {
            entry.feed.stop()
            cache.delete(key)
          }
        }, lingerMs)
      }
    },
  }
}

/** All live feeds (used by the Command Bar to search the Tab's cache). */
export function liveFeeds(): WatchFeed[] {
  return [...cache.values()].map((e) => e.feed)
}

/** Looks a resource up in every live feed (shared cache). */
export function findSummaryInFeeds(uid: string | undefined): Summary | undefined {
  if (!uid) return undefined
  for (const e of cache.values()) {
    const s = e.feed.state.items.get(uid)
    if (s) return s
  }
  return undefined
}

export function restartAllFeeds() {
  for (const e of cache.values()) e.feed.restart()
}

export function feedKey(req: { context: string; namespaces: string[]; selector: unknown }): string {
  return JSON.stringify([req.context, [...req.namespaces].sort(), req.selector], (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
}

/**
 * Subscribes a component to the feed for `key` (null = no stream).
 * Returns the feed (or null) and re-renders at most once per frame on change.
 */
export function useFeed(key: string | null, make: () => WatchRequest, lingerMs?: number): WatchFeed | null {
  const [feed, setFeed] = useState<WatchFeed | null>(null)
  useEffect(() => {
    if (!key) {
      setFeed(null)
      return
    }
    const h = acquireFeed(key, make, lingerMs)
    setFeed(h.feed)
    return h.release
    // `make` is derived from `key` by contract.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  useSyncExternalStore(feed ? feed.subscribe : noopSubscribe, feed ? feed.getVersion : zero)
  return feed && feed.key === key ? feed : null
}

/**
 * Subscribes to one item of a feed (shares the stream with the Pane showing
 * it). Re-renders only when that item object changes.
 */
export function useFeedItem(key: string | null, make: () => WatchRequest, uid: string | undefined): Summary | undefined {
  const [feed, setFeed] = useState<WatchFeed | null>(null)
  useEffect(() => {
    if (!key) {
      setFeed(null)
      return
    }
    const h = acquireFeed(key, make)
    setFeed(h.feed)
    return h.release
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return useSyncExternalStore(feed ? feed.subscribe : noopSubscribe, () => (feed && uid ? feed.state.items.get(uid) : undefined))
}

const noopSubscribe = () => () => {}
const zero = () => 0
