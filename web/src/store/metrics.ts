import { useEffect, useState, useSyncExternalStore } from 'react'
import { Code } from '@connectrpc/connect'
import { api } from '@/api/client'
import { backoffDelay, errorCode, isAbort, sleep } from '@/api/errors'
import { tsToMs } from '@/lib/time'

const MAX_POINTS = 64 // ~16 minutes at 15s

export interface Series {
  t: number[]
  cpu: number[] // millicores
  mem: number[] // bytes
}

export type MetricsStatus = 'loading' | 'available' | 'unavailable'

/** One WatchMetrics stream (per Context / scope / pods-vs-nodes), shared by Panes. */
class MetricsFeed {
  status: MetricsStatus = 'loading'
  series = new Map<string, Series>()
  version = 0
  private listeners = new Set<() => void>()
  private abort = new AbortController()
  refs = 0
  timer?: ReturnType<typeof setTimeout>
  private readonly context: string
  private readonly namespaces: string[]
  private readonly nodes: boolean

  constructor(context: string, namespaces: string[], nodes: boolean) {
    this.context = context
    this.namespaces = namespaces
    this.nodes = nodes
    void this.run()
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getVersion = () => this.version

  private emit() {
    this.version++
    for (const l of this.listeners) l()
  }

  stop() {
    this.abort.abort()
  }

  private async run() {
    const signal = this.abort.signal
    let attempt = 0
    while (!signal.aborted) {
      try {
        for await (const batch of api().metrics.watchMetrics({ context: this.context, namespaces: this.namespaces, nodes: this.nodes }, { signal })) {
          attempt = 0
          for (const s of batch.samples) {
            const key = metricsKey(s.ref?.namespace ?? '', s.ref?.name ?? '')
            let ser = this.series.get(key)
            if (!ser) {
              ser = { t: [], cpu: [], mem: [] }
              this.series.set(key, ser)
            }
            const t = tsToMs(s.time)
            if (ser.t.length && t <= ser.t[ser.t.length - 1]) continue
            ser.t.push(t)
            ser.cpu.push(Number(s.usage?.cpuMillis ?? 0n))
            ser.mem.push(Number(s.usage?.memoryBytes ?? 0n))
            if (ser.t.length > MAX_POINTS) {
              ser.t.shift()
              ser.cpu.shift()
              ser.mem.shift()
            }
          }
          this.status = 'available'
          this.emit()
        }
      } catch (e) {
        if (signal.aborted || isAbort(e)) return
        // No metrics-server: hide the columns quietly (US-11.2) and retry rarely.
        if (errorCode(e) === Code.Unavailable || errorCode(e) === Code.Unimplemented || errorCode(e) === Code.PermissionDenied) {
          if (this.status !== 'unavailable') {
            this.status = 'unavailable'
            this.emit()
          }
          await sleep(60_000, signal)
          continue
        }
      }
      await sleep(backoffDelay(attempt++), signal)
    }
  }
}

export function metricsKey(namespace: string, name: string) {
  return namespace ? `${namespace}/${name}` : name
}

const feeds = new Map<string, MetricsFeed>()

function acquire(context: string, namespaces: string[], nodes: boolean) {
  const key = JSON.stringify([context, [...namespaces].sort(), nodes])
  let f = feeds.get(key)
  if (!f) {
    f = new MetricsFeed(context, namespaces, nodes)
    feeds.set(key, f)
  }
  if (f.timer) clearTimeout(f.timer)
  f.refs++
  const feed = f
  return {
    feed,
    release() {
      feed.refs--
      if (feed.refs <= 0) {
        feed.timer = setTimeout(() => {
          if (feed.refs <= 0) {
            feed.stop()
            feeds.delete(key)
          }
        }, 30_000)
      }
    },
  }
}

export interface MetricsView {
  status: MetricsStatus
  series: Map<string, Series>
  version: number
}

const empty: MetricsView = { status: 'loading', series: new Map(), version: 0 }

/** Pod (or Node) metrics for a scope; `enabled=false` opens no stream. */
export function useMetrics(context: string, namespaces: string[], nodes: boolean, enabled: boolean): MetricsView {
  const [feed, setFeed] = useState<MetricsFeed | null>(null)
  const nsKey = [...namespaces].sort().join(',')
  useEffect(() => {
    if (!enabled || !context) {
      setFeed(null)
      return
    }
    const h = acquire(context, nsKey ? nsKey.split(',') : [], nodes)
    setFeed(h.feed)
    return h.release
  }, [context, nsKey, nodes, enabled])
  useSyncExternalStore(feed ? feed.subscribe : noop, feed ? feed.getVersion : zero)
  if (!feed) return empty
  return { status: feed.status, series: feed.series, version: feed.version }
}

const noop = () => () => {}
const zero = () => 0
