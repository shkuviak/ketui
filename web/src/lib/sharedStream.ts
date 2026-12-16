import { Code } from '@connectrpc/connect'
import { backoffDelay, errorCode, errorMessage, isAbort, sleep } from '@/api/errors'

/** A stream a cache can start once and stop when nobody uses it any more. */
export interface Stoppable {
  start(): void
  stop(): void
}

interface Entry<S> {
  stream: S
  refs: number
  timer?: ReturnType<typeof setTimeout>
}

/**
 * Streams shared by key and ref-counted (the Watch feeds, Problems, metrics, port-forwards): the
 * first user starts the stream; after the last one leaves it lingers `lingerMs`, so switching back
 * is instant, then stops.
 */
export class StreamCache<S extends Stoppable> {
  private readonly entries = new Map<string, Entry<S>>()
  private readonly lingerMs: number

  constructor(lingerMs = 20_000) {
    this.lingerMs = lingerMs
  }

  /** The stream for `key` (made and started on first use); `release` once done with it. */
  acquire(key: string, make: () => S, lingerMs = this.lingerMs): { stream: S; release: () => void } {
    let e = this.entries.get(key)
    if (!e) {
      e = { stream: make(), refs: 0 }
      this.entries.set(key, e)
      e.stream.start()
    }
    clearTimeout(e.timer)
    e.timer = undefined
    e.refs++
    const entry = e
    let released = false
    return {
      stream: entry.stream,
      release: () => {
        if (released) return
        released = true
        if (--entry.refs > 0) return
        entry.timer = setTimeout(() => {
          if (entry.refs > 0 || this.entries.get(key) !== entry) return
          entry.stream.stop()
          this.entries.delete(key)
        }, lingerMs)
      },
    }
  }

  /** The live streams (in use or lingering). */
  streams(): S[] {
    return [...this.entries.values()].map((e) => e.stream)
  }
}

/** What a stream shows after an error: lasting ones (no permission, credentials, not found) by name. */
export type StreamErrorStatus = 'forbidden' | 'auth' | 'notfound' | 'reconnecting'

export function streamErrorStatus(e: unknown): { status: StreamErrorStatus; message: string } {
  const code = errorCode(e)
  const status = code === Code.PermissionDenied ? 'forbidden' : code === Code.Unauthenticated ? 'auth' : code === Code.NotFound ? 'notfound' : 'reconnecting'
  return { status, message: errorMessage(e) }
}

export interface ReconnectHooks {
  /** Reads one stream until it ends. Call `connected()` on each message: the backoff starts over. */
  read: (signal: AbortSignal, connected: () => void) => Promise<void>
  /** The stream ended without an error. */
  onEnd?: () => void
  /** The stream failed; return a delay (ms) to wait instead of the backoff. */
  onError?: (e: unknown) => number | void
}

/** Reads a server stream again and again until `signal` aborts, waiting a growing backoff in between. */
export async function reconnecting(signal: AbortSignal, h: ReconnectHooks): Promise<void> {
  let attempt = 0
  while (!signal.aborted) {
    let wait: number | void = undefined
    try {
      await h.read(signal, () => (attempt = 0))
      if (signal.aborted) return
      h.onEnd?.()
    } catch (e) {
      if (signal.aborted || isAbort(e)) return
      wait = h.onError?.(e)
    }
    await sleep(wait ?? backoffDelay(attempt++), signal)
  }
}
