import { create } from 'zustand'
import { toast } from 'sonner'
import type { ContextInfo } from '@/gen/ketui/v1/services_pb'
import type { Kind, RelationInfo } from '@/gen/ketui/v1/types_pb'
import type { Layout } from '@/gen/ketui/v1/services_pb'
import { api } from '@/api/client'
import { backoffDelay, errorMessage, isAbort, sleep } from '@/api/errors'
import { kindKey, sameKind, toKindRef, type KindId } from '@/lib/k8s'
import { restartAllFeeds } from './feed'
import { useCommands } from './commands'

export type BackendStatus = 'connecting' | 'up' | 'down'

interface ClusterState {
  backend: BackendStatus
  backendVersion: string
  backendError: string
  contexts: ContextInfo[]
  contextsLoaded: boolean
  /** Kinds by Context, from its discovery. Read them through `knownKinds` unless only discovery's will do. */
  kinds: Record<string, Kind[]>
  /** The kinds the Backend knows without asking a cluster: the same for every Context. */
  builtinKinds: Kind[] | undefined
  kindsError: Record<string, string>
  namespaces: Record<string, string[]>
  relations: Record<string, RelationInfo[]>
  layouts: Layout[]
  /** GetLayoutsResponse.load_error: layouts.yaml is invalid (previous Layouts kept). */
  layoutsError: string
}

export const useCluster = create<ClusterState>(() => ({
  backend: 'connecting',
  backendVersion: '',
  backendError: '',
  contexts: [],
  contextsLoaded: false,
  kinds: {},
  builtinKinds: undefined,
  kindsError: {},
  namespaces: {},
  relations: {},
  layouts: [],
  layoutsError: '',
}))

type KindsState = Pick<ClusterState, 'kinds' | 'kindsError' | 'builtinKinds'>

/** What is known of a Context's kinds so far: the built-in ones until its discovery answers. */
export function knownKinds(s: Pick<KindsState, 'kinds' | 'builtinKinds'>, context: string): Kind[] | undefined {
  return s.kinds[context] ?? s.builtinKinds
}

/**
 * Whether all there is to know about a kind in a Context has arrived: at once for a built-in kind,
 * else with discovery (a failed one counts). `kind` undefined = rows of any kind.
 */
export function kindSettled(s: KindsState, context: string, kind: KindId | undefined): boolean {
  if (s.kinds[context] || s.kindsError[context]) return true
  return !!kind && !!s.builtinKinds?.some((k) => sameKind(k, kind))
}

const inflight = new Map<string, Promise<unknown>>()
function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const p = inflight.get(key) as Promise<T> | undefined
  if (p) return p
  const np = fn().finally(() => inflight.delete(key))
  inflight.set(key, np)
  return np
}

/** Failed kind loads by Context: a later (unforced) load waits out a growing backoff. */
const KIND_RETRIES = 6
const kindFailures = new Map<string, { attempts: number; retryAt: number }>()

export function loadKinds(context: string, force = false): Promise<Kind[]> {
  const have = useCluster.getState().kinds[context]
  if (have && !force) return Promise.resolve(have)
  const failed = kindFailures.get(context)
  if (failed && !force && Date.now() < failed.retryAt) return Promise.resolve([])
  return once(`kinds:${context}`, async () => {
    try {
      const res = await api().resources.listKinds({ context })
      kindFailures.delete(context)
      useCluster.setState((s) => ({ kinds: { ...s.kinds, [context]: res.kinds }, kindsError: { ...s.kindsError, [context]: '' } }))
      return res.kinds
    } catch (e) {
      const attempts = (kindFailures.get(context)?.attempts ?? 0) + 1
      const delay = backoffDelay(attempts)
      kindFailures.set(context, { attempts, retryAt: Date.now() + delay })
      // Retry by itself for a while (a flaky discovery); after that, a reconnect reloads every Context's kinds.
      if (attempts < KIND_RETRIES) setTimeout(() => void loadKinds(context), delay)
      const msg = errorMessage(e)
      // The same error again: no new state, so subscribers don't re-render (and retry) for nothing.
      if (useCluster.getState().kindsError[context] !== msg) useCluster.setState((s) => ({ kindsError: { ...s.kindsError, [context]: msg } }))
      return []
    }
  })
}

/** Loads the built-in kinds, once. A failure only means that Panes wait for discovery. */
export async function loadBuiltinKinds(): Promise<void> {
  if (useCluster.getState().builtinKinds) return
  await once('builtin-kinds', async () => {
    try {
      const res = await api().resources.listBuiltinKinds({})
      useCluster.setState({ builtinKinds: res.kinds })
    } catch {
      // The next connection to the Backend asks again.
    }
  })
}

export function loadNamespaces(context: string, force = false): Promise<string[]> {
  const have = useCluster.getState().namespaces[context]
  if (have && !force) return Promise.resolve(have)
  return once(`ns:${context}`, async () => {
    try {
      const res = await api().contexts.listNamespaces({ context })
      const list = [...res.namespaces].sort()
      useCluster.setState((s) => ({ namespaces: { ...s.namespaces, [context]: list } }))
      return list
    } catch {
      return have ?? []
    }
  })
}

export function loadRelations(kind: KindId): Promise<RelationInfo[]> {
  const key = kindKey(kind)
  const have = useCluster.getState().relations[key]
  if (have) return Promise.resolve(have)
  return once(`rel:${key}`, async () => {
    try {
      const res = await api().resources.listRelations({ kind: toKindRef(kind) })
      useCluster.setState((s) => ({ relations: { ...s.relations, [key]: res.relations } }))
      return res.relations
    } catch {
      return []
    }
  })
}

export function contextInfo(name: string): ContextInfo | undefined {
  return useCluster.getState().contexts.find((c) => c.name === name)
}

/** Layout for a kind: exact match, else the default Layout (empty kind). */
export function layoutFor(layouts: Layout[], kind: KindId): Layout | undefined {
  return (
    layouts.find((l) => l.kind && l.kind.kind === kind.kind && l.kind.group === kind.group) ??
    layouts.find((l) => !l.kind || !l.kind.kind)
  )
}

/**
 * Keeps the Backend connection alive: WatchContexts (which also counts as the
 * "connected client" for idle shutdown) and WatchLayouts. When the stream
 * breaks we probe Hello; if that fails too the Backend is considered gone and
 * the full-screen overlay shows until it's back (US-13.3).
 */
export function startBackendMonitor(signal: AbortSignal) {
  void contextsLoop(signal)
  void layoutsLoop(signal)
  void commandsLoop(signal)
}

async function contextsLoop(signal: AbortSignal) {
  let attempt = 0
  let wasDown = false
  while (!signal.aborted) {
    try {
      const hello = await api().system.hello({ clientKind: 'web', clientVersion: __APP_VERSION__ }, { signal, timeoutMs: 5000 })
      useCluster.setState({ backend: 'up', backendVersion: hello.backendVersion, backendError: '' })
      void loadBuiltinKinds()
      if (wasDown) {
        wasDown = false
        restartAllFeeds()
        const ctxs = Object.keys(useCluster.getState().kinds)
        ctxs.forEach((c) => void loadKinds(c, true))
      }
      attempt = 0
      for await (const res of api().contexts.watchContexts({}, { signal })) {
        useCluster.setState({ contexts: res.contexts, contextsLoaded: true })
      }
    } catch (e) {
      if (signal.aborted || isAbort(e)) return
      // Probe: is it just the stream, or the whole Backend?
      try {
        await api().system.hello({ clientKind: 'web', clientVersion: __APP_VERSION__ }, { signal, timeoutMs: 3000 })
      } catch (e2) {
        if (signal.aborted) return
        wasDown = true
        useCluster.setState({ backend: 'down', backendError: errorMessage(e2) })
      }
    }
    await sleep(backoffDelay(attempt++), signal)
  }
}

let lastLayoutsError = ''
/** layouts.yaml is broken: one error toast per distinct message; cleared by a valid edit / save (US-16.6). */
function reportLayoutsError(msg: string) {
  if (msg && msg !== lastLayoutsError) toast.error('layouts.yaml is invalid, keeping the previous Layouts', { description: msg, duration: 10_000 })
  lastLayoutsError = msg
}

let lastCommandsError = ''
/** commands.yaml is broken: one error toast per distinct message (US-7.8). */
function reportCommandsError(msg: string) {
  if (msg && msg !== lastCommandsError) toast.error('commands.yaml is invalid, keeping the previous commands', { description: msg, duration: 10_000 })
  lastCommandsError = msg
}

async function commandsLoop(signal: AbortSignal) {
  let attempt = 0
  while (!signal.aborted) {
    try {
      for await (const res of api().commands.watchCommands({}, { signal })) {
        useCommands.setState({ commands: res.commands, error: res.error, path: res.path, loaded: true })
        reportCommandsError(res.error)
        attempt = 0
      }
    } catch (e) {
      if (signal.aborted || isAbort(e)) return
    }
    await sleep(backoffDelay(attempt++), signal)
  }
}

async function layoutsLoop(signal: AbortSignal) {
  let attempt = 0
  while (!signal.aborted) {
    try {
      for await (const res of api().state.watchLayouts({}, { signal })) {
        useCluster.setState({ layouts: res.layouts, layoutsError: res.loadError })
        reportLayoutsError(res.loadError)
        attempt = 0
      }
    } catch (e) {
      if (signal.aborted || isAbort(e)) return
    }
    await sleep(backoffDelay(attempt++), signal)
  }
}
