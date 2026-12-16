import { useEffect, useRef, useState } from 'react'
import type { ResourceRef } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { backoffDelay, errorMessage, isAbort, sleep } from '@/api/errors'
import { stripAnsi } from './ansi'

export interface LogEntry {
  id: number
  pod: string
  container: string
  text: string
  timestamp: string
  /** Lower-cased text without escapes, for search. */
  plain: string
  /** Inline notice instead of a log line: a non-fatal source error, or (info) a change in what is followed. */
  notice?: boolean
  /** The notice is informational: a new pod joined, a container restarted, a pod was deleted (US-8.6). */
  info?: boolean
}

export type LogStatus = 'connecting' | 'streaming' | 'ended' | 'reconnecting' | 'error'

export const MAX_LINES = 50_000

/** How far back a Logs Pane reads (US-8.2): the last lines, or a time range (its newest MAX_LINES). */
export interface LogRange {
  id: string
  label: string
  tailLines: bigint
  sinceSeconds: bigint
}

export const LOG_RANGES: readonly LogRange[] = [
  { id: 'tail', label: 'last 500', tailLines: 500n, sinceSeconds: 0n },
  { id: '5m', label: 'last 5m', tailLines: BigInt(MAX_LINES), sinceSeconds: 300n },
  { id: '1h', label: 'last 1h', tailLines: BigInt(MAX_LINES), sinceSeconds: 3600n },
  { id: '24h', label: 'last 24h', tailLines: BigInt(MAX_LINES), sinceSeconds: 86_400n },
  { id: 'all', label: 'all (50k max)', tailLines: BigInt(MAX_LINES), sinceSeconds: 0n },
]

export interface LogStreamOptions {
  ref: ResourceRef
  /** More pods / workloads interleaved with `ref` (bulk logs). */
  refs?: ResourceRef[]
  container: string
  previous: boolean
  range: LogRange
  /** Bump to force a fresh stream (Reconnect). */
  nonce: number
}

const raf: (cb: () => void) => void =
  typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 16)

/**
 * Streams logs into a capped buffer. Timestamps are always requested (the `t`
 * toggle is display-only, so it never restarts the stream) and used to drop
 * duplicate lines after a reconnect.
 */
export function useLogStream(opts: LogStreamOptions, key: string) {
  const linesRef = useRef<LogEntry[]>([])
  const [version, setVersion] = useState(0)
  const [status, setStatus] = useState<LogStatus>('connecting')
  const [message, setMessage] = useState('')
  const seenContainers = useRef(new Set<string>())
  const seenPods = useRef(new Set<string>())
  const optsRef = useRef(opts)
  optsRef.current = opts

  useEffect(() => {
    const ctl = new AbortController()
    const signal = ctl.signal
    linesRef.current = []
    seenContainers.current = new Set()
    seenPods.current = new Set()
    setVersion((v) => v + 1)
    let nextId = 1
    let scheduled = false
    const lastTs = new Map<string, string>()
    const flush = () => {
      if (scheduled) return
      scheduled = true
      raf(() => {
        scheduled = false
        if (!signal.aborted) setVersion((v) => v + 1)
      })
    }
    const append = (entries: LogEntry[]) => {
      const buf = linesRef.current
      for (const e of entries) buf.push(e)
      if (buf.length > MAX_LINES) buf.splice(0, buf.length - MAX_LINES)
      flush()
    }

    const run = async () => {
      const { ref, refs, container, previous, range } = optsRef.current
      let attempt = 0
      let first = true
      while (!signal.aborted) {
        setStatus(first ? 'connecting' : 'reconnecting')
        try {
          const stream = api().logs.logs(
            { ref, refs: refs ?? [], container, follow: !previous, tailLines: range.tailLines, sinceSeconds: range.sinceSeconds, previous, timestamps: true },
            { signal },
          )
          let opened = false
          for await (const chunk of stream) {
            if (!opened) {
              opened = true
              attempt = 0
              setStatus('streaming')
              setMessage('')
            }
            const batch: LogEntry[] = []
            for (const l of chunk.lines) {
              const src = `${l.pod}/${l.container}`
              // After a reconnect, the tail repeats lines we already have.
              const prev = lastTs.get(src)
              if (!first && prev && l.timestamp && l.timestamp <= prev) continue
              if (l.timestamp) lastTs.set(src, l.timestamp)
              if (l.container) seenContainers.current.add(l.container)
              if (l.pod) seenPods.current.add(l.pod)
              batch.push({ id: nextId++, pod: l.pod, container: l.container, text: l.text, timestamp: l.timestamp, plain: stripAnsi(l.text).toLowerCase() })
            }
            if (chunk.info) {
              batch.push({ id: nextId++, pod: '', container: '', text: chunk.info, timestamp: '', plain: chunk.info.toLowerCase(), notice: true, info: true })
            }
            if (chunk.error) {
              batch.push({ id: nextId++, pod: '', container: '', text: chunk.error, timestamp: '', plain: chunk.error.toLowerCase(), notice: true })
              setMessage(chunk.error)
            }
            if (batch.length) append(batch)
            if (!opened) setStatus('streaming')
          }
          if (signal.aborted) return
          if (previous) {
            setStatus('ended')
            return
          }
          // A following stream that ends: the container stopped or the connection dropped.
          setStatus('reconnecting')
        } catch (e) {
          if (signal.aborted || isAbort(e)) return
          setMessage(errorMessage(e))
          setStatus(previous ? 'error' : 'reconnecting')
          if (previous) return
        }
        first = false
        await sleep(backoffDelay(attempt++), signal)
      }
    }
    void run()
    return () => ctl.abort()
  }, [key])

  return {
    lines: linesRef.current,
    version,
    status,
    message,
    containers: [...seenContainers.current],
    pods: [...seenPods.current],
    clear: () => {
      linesRef.current.length = 0
      setVersion((v) => v + 1)
    },
  }
}
