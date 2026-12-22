import { StreamStatus_Code, WatchEvent_Type, type WatchEvent } from '@/gen/ketui/v1/services_pb'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { summaryKey } from '@/lib/k8s'

/**
 * Status of one Pane's Watch stream, as shown in the pane header / status bar.
 * - connecting: first stream not yet open
 * - syncing: initial snapshot arriving
 * - synced: snapshot complete, live
 * - reconnecting: stream dropped (or Backend reports cluster unreachable); last data kept
 * - forbidden / auth / notfound: terminal-ish states reported by the Backend
 */
export type FeedStatus = 'connecting' | 'syncing' | 'synced' | 'reconnecting' | 'forbidden' | 'auth' | 'notfound' | 'error'

export interface FeedState {
  /** Current, displayed set of resources keyed by `summaryKey`. */
  items: Map<string, Summary>
  /** Snapshot being rebuilt after a reconnect; swapped into `items` on SYNCED. */
  next: Map<string, Summary> | null
  /** True once `items` holds a complete snapshot. */
  synced: boolean
  status: FeedStatus
  message: string
  /** What the rows may lack (a kind that can't be listed…), told by the Backend. */
  notices: string[]
  /** summaryKey → time of last live change, for the row highlight. */
  changed: Map<string, number>
  /** Bumped on every mutation; consumers memoise on it. */
  version: number
}

export type FeedAction =
  | { type: 'stream-start' }
  | { type: 'event'; event: WatchEvent; now: number }
  | { type: 'dropped'; message?: string }
  | { type: 'error'; status: FeedStatus; message: string }

export function initialFeedState(): FeedState {
  return { items: new Map(), next: null, synced: false, status: 'connecting', message: '', notices: [], changed: new Map(), version: 0 }
}


/**
 * Applies one action to a feed. For speed with 10k+ rows this MUTATES `state`
 * (Maps are updated in place) and returns it with `version` bumped; callers
 * treat `version` as the change signal.
 */
const LASTING: ReadonlySet<FeedStatus> = new Set(['forbidden', 'auth', 'notfound'])

export function feedReduce(state: FeedState, action: FeedAction): FeedState {
  switch (action.type) {
    case 'stream-start': {
      state.notices = [] // the new stream tells its own
      if (state.synced || state.items.size > 0) {
        // Keep showing the last known data (dimmed) until the new snapshot is complete.
        state.next = new Map()
        state.status = 'reconnecting'
      } else {
        state.next = null
        // A retry after a lasting error (no permission, kind not found, expired credentials) keeps
        // that status until the stream proves otherwise: flipping to "syncing" every retry made the
        // Pane, and a fleet view's `synced`, flicker.
        if (!LASTING.has(state.status)) state.status = 'syncing'
      }
      break
    }
    case 'event': {
      const ev = action.event
      const target = state.next ?? state.items
      const live = state.next === null && state.synced
      switch (ev.type) {
        case WatchEvent_Type.ADDED:
        case WatchEvent_Type.MODIFIED:
          for (const s of ev.summaries) {
            const id = summaryKey(s)
            target.set(id, s)
            if (live) state.changed.set(id, action.now)
          }
          break
        case WatchEvent_Type.DELETED:
          for (const s of ev.summaries) {
            const id = summaryKey(s)
            target.delete(id)
            state.changed.delete(id)
          }
          break
        case WatchEvent_Type.SYNCED:
          if (state.next) {
            state.items = state.next
            state.next = null
            state.changed = new Map()
          }
          state.synced = true
          state.status = 'synced'
          state.message = ''
          break
        case WatchEvent_Type.STATUS: {
          const code = ev.status?.code ?? StreamStatus_Code.UNSPECIFIED
          const msg = ev.status?.message ?? ''
          state.message = msg
          state.notices = ev.status?.notices ?? []
          switch (code) {
            case StreamStatus_Code.OK:
              state.status = state.synced && !state.next ? 'synced' : 'syncing'
              break
            case StreamStatus_Code.RECONNECTING:
              state.status = 'reconnecting'
              break
            case StreamStatus_Code.FORBIDDEN:
              state.status = 'forbidden'
              break
            case StreamStatus_Code.AUTH_ERROR:
              state.status = 'auth'
              break
            case StreamStatus_Code.NOT_FOUND:
              state.status = 'notfound'
              break
          }
          break
        }
      }
      break
    }
    case 'dropped':
      state.status = 'reconnecting'
      if (action.message) state.message = action.message
      break
    case 'error':
      state.status = action.status
      state.message = action.message
      break
  }
  state.version++
  return state
}
