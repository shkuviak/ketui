import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { Code } from '@connectrpc/connect'
import type { WatchRequest } from '@/gen/ketui/v1/services_pb'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { backoffDelay, errorCode, errorMessage, isAbort, sleep } from '@/api/errors'
import { resourceKey } from '@/lib/k8s'
import type { SelRef } from './tabs'
import { feedReduce, initialFeedState, type FeedAction, type FeedState, type FeedStatus } from './feedReducer'

const raf: (cb: () => void) => void =
  typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 16)

/**
 * One Watch stream with its store. Reconnects with backoff; notifies
 * subscribers at most once per animation frame.
 */
/**
 * One frame flush for every feed: feeds that changed during a frame notify their listeners in the
 * same callback, so React renders once for all of them (a fleet Tab's members, a Pane and its
 * Linked Panes) instead of once per feed.
 */
const dirty = new Set<WatchFeed>()
let flushScheduled = false
function scheduleNotify(f: WatchFeed) {
  dirty.add(f)
  if (flushScheduled) return
  flushScheduled = true
  raf(() => {
    flushScheduled = false
    const feeds = [...dirty]
    dirty.clear()
    for (const feed of feeds) feed.notify()
  })
}

export class WatchFeed {
  state: FeedState = initialFeedState()
  private listeners = new Set<() => void>()
  private abort: AbortController | null = null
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
    scheduleNotify(this)
  }

  /** Called by the frame flush. */
  notify() {
    for (const l of this.listeners) l()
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
export function findSummaryInFeeds(sel: SelRef | undefined): Summary | undefined {
  const key = resourceKey(sel)
  if (!key) return undefined
  for (const e of cache.values()) {
    const s = e.feed.state.items.get(key)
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
export function useFeedItem(key: string | null, make: () => WatchRequest, sel: SelRef | undefined): Summary | undefined {
  const id = resourceKey(sel)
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
  return useSyncExternalStore(feed ? feed.subscribe : noopSubscribe, () => (feed && id ? feed.state.items.get(id) : undefined))
}

// ---------- FeedView: what a table Pane reads (one Context, or several merged) ----------

/** A Watch to open: its cache key, the request (derived from the key) and the Context it reads. */
export interface FeedSpec {
  key: string
  make: () => WatchRequest
  context: string
}

/** The state of one Context's stream in a merged view (fleet Tabs: the member strip). */
export interface MemberState {
  context: string
  status: FeedStatus
  message: string
  synced: boolean
  count: number
}

/**
 * The resources a table Pane shows, with their stream status. It reads the feeds' live state, so
 * one object serves every render; `version` changes whenever the data does. With one spec it is
 * that feed; with several (a fleet Tab) it is their union, rows keyed by `summaryKey` so they
 * never collide, plus each Context's state in `members`.
 */
export interface FeedView {
  readonly version: number
  readonly size: number
  /** Every member holds a complete snapshot, or has failed for good (it can't block the rest). */
  readonly synced: boolean
  readonly status: FeedStatus
  readonly message: string
  values(): Iterable<Summary>
  get(key: string): Summary | undefined
  /** When the row last changed live (highlight). */
  changedAt(key: string): number | undefined
  /** Per-Context state, in spec order (one entry for a single feed). */
  readonly members: MemberState[]
}

/** Statuses after which a member is done loading: it shows what it has (or its error). */
const SETTLED: ReadonlySet<FeedStatus> = new Set(['synced', 'reconnecting', 'forbidden', 'auth', 'notfound', 'error'])

function memberOf(context: string, f: WatchFeed): MemberState {
  const st = f.state
  return { context, status: st.status, message: st.message, synced: st.synced, count: st.items.size }
}

/**
 * Aggregated status of several members: theirs when they agree; otherwise still loading while one
 * is, else synced. A member that fails or reconnects alone doesn't dim or hide the others' rows:
 * its state shows in the member strip instead.
 */
export function mergedStatus(members: readonly MemberState[]): FeedStatus {
  if (!members.length) return 'connecting'
  if (members.every((m) => m.status === members[0].status)) return members[0].status
  if (members.some((m) => m.status === 'connecting' || m.status === 'syncing')) return 'syncing'
  return 'synced'
}

export function makeFeedView(feeds: ReadonlyArray<readonly [string, WatchFeed]>): FeedView {
  if (feeds.length === 1) {
    const [context, f] = feeds[0]
    return {
      get version() {
        return f.state.version
      },
      get size() {
        return f.state.items.size
      },
      get synced() {
        return f.state.synced
      },
      get status() {
        return f.state.status
      },
      get message() {
        return f.state.message
      },
      values: () => f.state.items.values(),
      get: (key) => f.state.items.get(key),
      changedAt: (key) => f.state.changed.get(key),
      get members() {
        return [memberOf(context, f)]
      },
    }
  }
  const members = () => feeds.map(([c, f]) => memberOf(c, f))
  // Keys are `<context>|<id>` (`summaryKey`), and ids never contain `|`: route to that member.
  const byContext = new Map(feeds.map(([c, f]) => [c, f]))
  const owner = (key: string) => byContext.get(key.slice(0, key.lastIndexOf('|')))
  return {
    get version() {
      return feeds.reduce((v, [, f]) => v + f.state.version, 0)
    },
    get size() {
      return feeds.reduce((n, [, f]) => n + f.state.items.size, 0)
    },
    get synced() {
      return feeds.every(([, f]) => f.state.synced || SETTLED.has(f.state.status))
    },
    get status() {
      return mergedStatus(members())
    },
    message: '',
    *values() {
      for (const [, f] of feeds) yield* f.state.items.values()
    },
    get: (key) => owner(key)?.state.items.get(key),
    changedAt: (key) => owner(key)?.state.changed.get(key),
    get members() {
      return members()
    },
  }
}

/** Identity of a set of specs (the Pane's content: a new value clears its Selection). */
export function feedsKey(specs: readonly FeedSpec[]): string {
  return specs.map((s) => s.key).join('\n')
}

/**
 * Subscribes a Pane to its feeds (none = no stream) and returns their view, re-rendering at most
 * once per frame of change. Each feed is shared through the cache like `useFeed`.
 */
export function useFeeds(specs: readonly FeedSpec[]): FeedView | null {
  const key = feedsKey(specs)
  const [view, setView] = useState<{ key: string; view: FeedView; feeds: WatchFeed[] } | null>(null)
  useEffect(() => {
    if (!key) {
      setView(null)
      return
    }
    const handles = specs.map((s) => [s.context, acquireFeed(s.key, s.make)] as const)
    const feeds = handles.map(([c, h]) => [c, h.feed] as const)
    setView({ key, view: makeFeedView(feeds), feeds: feeds.map(([, f]) => f) })
    return () => handles.forEach(([, h]) => h.release())
    // `specs` are derived from `key` by contract.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const subscribe = useCallback(
    (fn: () => void) => {
      const unsubs = (view?.feeds ?? []).map((f) => f.subscribe(fn))
      return () => unsubs.forEach((u) => u())
    },
    [view],
  )
  useSyncExternalStore(subscribe, () => view?.view.version ?? 0)
  return view && view.key === key ? view.view : null
}

const noopSubscribe = () => () => {}
const zero = () => 0
