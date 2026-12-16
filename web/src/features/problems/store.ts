import { useEffect, useState, useSyncExternalStore } from 'react'
import { Health, type Problem, type Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { reconnecting, StreamCache, streamErrorStatus } from '@/lib/sharedStream'
import type { FeedStatus } from '@/store/feedReducer'
import { resourceKey } from '@/lib/k8s'
import type { SelRef } from '@/store/tabs'

export interface ProblemsState {
  problems: Problem[]
  status: FeedStatus
  message: string
  /** The first list arrived (the empty state is real, not "loading"). */
  synced: boolean
  version: number
}

const INITIAL: ProblemsState = { problems: [], status: 'connecting', message: '', synced: false, version: 0 }

/** One `WatchProblems` stream (Context + Namespace Scope). Reconnects with backoff. */
export class ProblemsFeed {
  state: ProblemsState = INITIAL
  private listeners = new Set<() => void>()
  private abort: AbortController | null = null
  readonly key: string
  private readonly context: string
  private readonly namespaces: string[]

  constructor(key: string, context: string, namespaces: string[]) {
    this.key = key
    this.context = context
    this.namespaces = namespaces
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  get = () => this.state

  private set(p: Partial<ProblemsState>) {
    this.state = { ...this.state, ...p, version: this.state.version + 1 }
    for (const l of this.listeners) l()
  }

  start() {
    if (this.abort) return
    this.abort = new AbortController()
    void this.run(this.abort.signal)
  }

  stop() {
    this.abort?.abort()
    this.abort = null
  }

  private run(signal: AbortSignal) {
    return reconnecting(signal, {
      read: async (signal, connected) => {
        if (this.state.synced) this.set({ status: 'reconnecting' })
        for await (const res of api().resources.watchProblems({ context: this.context, namespaces: this.namespaces }, { signal })) {
          this.set({ problems: res.problems, status: 'synced', message: '', synced: true })
          connected()
        }
      },
      onEnd: () => this.set({ status: 'reconnecting' }),
      onError: (e) => this.set(streamErrorStatus(e)),
    })
  }
}

const cache = new StreamCache<ProblemsFeed>()

export function problemsKey(context: string, namespaces: string[]): string {
  return JSON.stringify([context, [...namespaces].sort()])
}

function acquire(context: string, namespaces: string[]) {
  const key = problemsKey(context, namespaces)
  const h = cache.acquire(key, () => new ProblemsFeed(key, context, namespaces))
  return { feed: h.stream, release: h.release }
}

const noopSubscribe = () => () => {}
const initial = () => INITIAL

/** The Problems of a Context in a Namespace Scope (shared stream, live). `context` null = none. */
export function useProblems(context: string | null, namespaces: string[]): ProblemsState {
  const key = context ? problemsKey(context, namespaces) : null
  const [feed, setFeed] = useState<ProblemsFeed | null>(null)
  useEffect(() => {
    if (!context) {
      setFeed(null)
      return
    }
    const h = acquire(context, namespaces)
    setFeed(h.feed)
    return h.release
    // `namespaces` is part of `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const live = feed && feed.key === key ? feed : null
  return useSyncExternalStore(live ? live.subscribe : noopSubscribe, live ? live.get : initial)
}

/** The Summary of a resource that has a Problem, from any live Problems stream. */
export function findProblemSummary(sel: SelRef | undefined): Summary | undefined {
  const key = resourceKey(sel)
  if (!key) return undefined
  for (const f of cache.streams()) {
    const p = f.state.problems.find((x) => resourceKey(x.summary?.ref) === key)
    if (p?.summary) return p.summary
  }
  return undefined
}

/** Severity counts for the status-bar badge. */
export function countBySeverity(problems: Problem[]): { errors: number; warnings: number } {
  let errors = 0
  let warnings = 0
  for (const p of problems) {
    if (p.severity === Health.ERROR) errors++
    else warnings++
  }
  return { errors, warnings }
}
