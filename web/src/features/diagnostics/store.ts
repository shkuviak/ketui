import { useEffect, useSyncExternalStore } from 'react'
import type { LogEntry, Task } from '@/gen/ketui/v1/diagnostics_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { reconnecting, StreamCache, type Stoppable } from '@/lib/sharedStream'

/** How many log entries are kept here, as many as in the Backend. */
const KEEP_LOGS = 2000

export interface FeedView<T> {
  data: T
  /** Connected, with its first message received. */
  live: boolean
  message: string
}

type Read<T> = (signal: AbortSignal, set: (next: T) => void, get: () => T) => Promise<void>

/** One Backend stream, shared by what shows it and reconnecting with backoff. */
class Feed<T> implements Stoppable {
  private view: FeedView<T>
  private readonly listeners = new Set<() => void>()
  private abort: AbortController | null = null
  private readonly empty: T
  private readonly read: Read<T>

  constructor(empty: T, read: Read<T>) {
    this.empty = empty
    this.read = read
    this.view = { data: empty, live: false, message: '' }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  get = () => this.view

  private set(p: Partial<FeedView<T>>) {
    this.view = { ...this.view, ...p }
    for (const l of this.listeners) l()
  }

  start() {
    if (this.abort) return
    this.abort = new AbortController()
    void reconnecting(this.abort.signal, {
      read: (signal, connected) =>
        this.read(
          signal,
          (data) => {
            this.set({ data, live: true, message: '' })
            connected()
          },
          () => this.view.data,
        ),
      onEnd: () => this.set({ live: false }),
      onError: (e) => this.set({ live: false, message: errorMessage(e) }),
    })
  }

  stop() {
    this.abort?.abort()
    this.abort = null
    this.view = { data: this.empty, live: false, message: '' }
  }
}

export interface Tasks {
  running: Task[]
  finished: Task[]
}

const tasksFeed = new Feed<Tasks>({ running: [], finished: [] }, async (signal, set) => {
  for await (const res of api().diagnostics.watchTasks({}, { signal })) set({ running: res.running, finished: res.finished })
})

const logsFeed = new Feed<LogEntry[]>([], async (signal, set, get) => {
  let first = true // the first message has every kept entry: it replaces what an earlier stream sent
  for await (const res of api().diagnostics.watchLogs({}, { signal })) {
    set((first ? res.entries : [...get(), ...res.entries]).slice(-KEEP_LOGS))
    first = false
  }
})

const tasksCache = new StreamCache<Feed<Tasks>>()
const logsCache = new StreamCache<Feed<LogEntry[]>>()

/** The Backend's running and last finished tasks, live. */
export function useTasks(): FeedView<Tasks> {
  useEffect(() => tasksCache.acquire('', () => tasksFeed).release, [])
  return useSyncExternalStore(tasksFeed.subscribe, tasksFeed.get)
}

/** The Backend's last log entries, live. */
export function useBackendLogs(): FeedView<LogEntry[]> {
  useEffect(() => logsCache.acquire('', () => logsFeed).release, [])
  return useSyncExternalStore(logsFeed.subscribe, logsFeed.get)
}
