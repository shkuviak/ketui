import { useEffect, useState, useSyncExternalStore } from 'react'
import { Code } from '@connectrpc/connect'
import { Health, type Problem, type Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { backoffDelay, errorCode, errorMessage, isAbort, sleep } from '@/api/errors'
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

  private async run(signal: AbortSignal) {
    let attempt = 0
    while (!signal.aborted) {
      try {
        if (this.state.synced) this.set({ status: 'reconnecting' })
        for await (const res of api().resources.watchProblems({ context: this.context, namespaces: this.namespaces }, { signal })) {
          this.set({ problems: res.problems, status: 'synced', message: '', synced: true })
          attempt = 0
        }
        if (signal.aborted) return
        this.set({ status: 'reconnecting' })
      } catch (e) {
        if (signal.aborted || isAbort(e)) return
        const code = errorCode(e)
        if (code === Code.PermissionDenied) this.set({ status: 'forbidden', message: errorMessage(e) })
        else if (code === Code.Unauthenticated) this.set({ status: 'auth', message: errorMessage(e) })
        else if (code === Code.NotFound) this.set({ status: 'notfound', message: errorMessage(e) })
        else this.set({ status: 'reconnecting', message: errorMessage(e) })
      }
      await sleep(backoffDelay(attempt++), signal)
    }
  }
}

interface Entry {
  feed: ProblemsFeed
  refs: number
  timer?: ReturnType<typeof setTimeout>
}

const cache = new Map<string, Entry>()

export function problemsKey(context: string, namespaces: string[]): string {
  return JSON.stringify([context, [...namespaces].sort()])
}

function acquire(context: string, namespaces: string[], lingerMs = 20_000) {
  const key = problemsKey(context, namespaces)
  let e = cache.get(key)
  if (!e) {
    e = { feed: new ProblemsFeed(key, context, namespaces), refs: 0 }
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
      if (--entry.refs > 0) return
      entry.timer = setTimeout(() => {
        if (entry.refs > 0) return
        entry.feed.stop()
        cache.delete(key)
      }, lingerMs)
    },
  }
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
  for (const e of cache.values()) {
    const p = e.feed.state.problems.find((x) => resourceKey(x.summary?.ref) === key)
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
