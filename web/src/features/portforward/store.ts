import { useEffect, useSyncExternalStore } from 'react'
import type { PortForward } from '@/gen/ketui/v1/portforward_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { reconnecting, StreamCache } from '@/lib/sharedStream'
import type { FeedStatus } from '@/store/feedReducer'

export interface PortForwardsState {
  list: PortForward[]
  status: FeedStatus
  message: string
  /** The first list arrived. */
  synced: boolean
}

const INITIAL: PortForwardsState = { list: [], status: 'connecting', message: '', synced: false }

/**
 * The Backend's port-forwards (every Context): one `WatchPortForwards` stream shared by the
 * status-bar badge and the list view, kept 20s after its last user, reconnecting with backoff.
 */
class PortForwardsFeed {
  state: PortForwardsState = INITIAL
  private listeners = new Set<() => void>()
  private abort: AbortController | null = null

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  get = () => this.state

  private set(p: Partial<PortForwardsState>) {
    this.state = { ...this.state, ...p }
    for (const l of this.listeners) l()
  }

  start() {
    if (this.abort) return
    this.abort = new AbortController()
    const signal = this.abort.signal
    void reconnecting(signal, {
      read: async (signal, connected) => {
        if (this.state.synced) this.set({ status: 'reconnecting' })
        for await (const res of api().portForwards.watchPortForwards({ context: '' }, { signal })) {
          this.set({ list: res.portForwards, status: 'synced', message: '', synced: true })
          connected()
        }
      },
      onEnd: () => this.set({ status: 'reconnecting' }),
      onError: (e) => this.set({ status: 'reconnecting', message: errorMessage(e) }),
    })
  }

  stop() {
    this.abort?.abort()
    this.abort = null
    this.state = INITIAL
  }
}

/** One stream for every Context: a cache of one. */
const cache = new StreamCache<PortForwardsFeed>()
const feed = new PortForwardsFeed()

/** Every port-forward of the Backend, live. */
export function usePortForwards(): PortForwardsState {
  useEffect(() => cache.acquire('', () => feed).release, [])
  return useSyncExternalStore(feed.subscribe, feed.get)
}

/** Current list (outside React). */
export function portForwardsNow(): PortForward[] {
  return feed.state.list
}
