import { useEffect, useSyncExternalStore } from 'react'
import type { PortForward } from '@/gen/ketui/v1/portforward_pb'
import { api } from '@/api/client'
import { backoffDelay, errorMessage, isAbort, sleep } from '@/api/errors'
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
  private users = 0
  private timer?: ReturnType<typeof setTimeout>

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  get = () => this.state

  private set(p: Partial<PortForwardsState>) {
    this.state = { ...this.state, ...p }
    for (const l of this.listeners) l()
  }

  acquire(lingerMs = 20_000): () => void {
    this.users++
    clearTimeout(this.timer)
    if (!this.abort) {
      this.abort = new AbortController()
      void this.run(this.abort.signal)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (--this.users > 0) return
      this.timer = setTimeout(() => {
        if (this.users > 0) return
        this.abort?.abort()
        this.abort = null
        this.state = INITIAL
      }, lingerMs)
    }
  }

  private async run(signal: AbortSignal) {
    let attempt = 0
    while (!signal.aborted) {
      try {
        if (this.state.synced) this.set({ status: 'reconnecting' })
        for await (const res of api().portForwards.watchPortForwards({ context: '' }, { signal })) {
          this.set({ list: res.portForwards, status: 'synced', message: '', synced: true })
          attempt = 0
        }
        if (signal.aborted) return
        this.set({ status: 'reconnecting' })
      } catch (e) {
        if (signal.aborted || isAbort(e)) return
        this.set({ status: 'reconnecting', message: errorMessage(e) })
      }
      await sleep(backoffDelay(attempt++), signal)
    }
  }
}

const feed = new PortForwardsFeed()

/** Every port-forward of the Backend, live. */
export function usePortForwards(): PortForwardsState {
  useEffect(() => feed.acquire(), [])
  return useSyncExternalStore(feed.subscribe, feed.get)
}

/** Current list (outside React). */
export function portForwardsNow(): PortForward[] {
  return feed.state.list
}
