import { create } from 'zustand'
import type { Command, RunCommandEvent } from '@/gen/ketui/v1/commands_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { makeRef, type KindId } from '@/lib/k8s'
import { uid } from '@/lib/utils'
import { useTabs, type SelRef } from './tabs'

// Custom commands (US-7.8, technical-specs §7.2). The Backend owns the definitions; the Frontend
// only lists them and asks to run one by id on a resource.

interface CommandsState {
  commands: Command[]
  /** Why commands.yaml is invalid ('' = valid). */
  error: string
  path: string
  loaded: boolean
}

export const useCommands = create<CommandsState>(() => ({ commands: [], error: '', path: '', loaded: false }))

/** Whether a command applies to a kind (case-insensitive; no kinds = every kind). */
export function commandApplies(c: Command, kind: KindId): boolean {
  if (!c.kinds.length) return true
  const g = kind.group.toLowerCase()
  const k = kind.kind.toLowerCase()
  return c.kinds.some((x) => x.group.toLowerCase() === g && x.kind.toLowerCase() === k)
}

/**
 * Commands offered on a kind: mutating ones are hidden in read-only Contexts (US-12.3), and
 * built-in presets only show when their program is installed (a user command whose program is
 * missing stays listed, disabled, so a typo in commands.yaml is visible).
 */
export function commandsFor(commands: Command[], kind: KindId | undefined, readOnly: boolean): Command[] {
  if (!kind) return []
  return commands.filter((c) => commandApplies(c, kind) && !(readOnly && c.mutating) && (c.available || !c.builtin))
}

/** Commands offered on a Selection: those that apply to at least one marked resource. */
export function commandsForAny(commands: Command[], kinds: KindId[], readOnly: boolean): Command[] {
  return commands.filter((c) => kinds.some((k) => commandApplies(c, k)) && !(readOnly && c.mutating) && (c.available || !c.builtin))
}

// ---------- runs ----------

export type RunState = 'queued' | 'running' | 'ok' | 'failed' | 'cancelled'

export interface OutputChunk {
  text: string
  stderr: boolean
}

export interface CommandRun {
  id: string
  commandId: string
  label: string
  /** The resource it runs on; the run's Context is `target.context`. */
  target: SelRef
  /** The program and its rendered arguments (empty until the Backend started it). */
  argv: string[]
  output: OutputChunk[]
  /** Characters dropped from the start of `output` (the Frontend keeps the last MAX_OUTPUT). */
  dropped: number
  state: RunState
  code?: number
  error?: string
  startedAt: number
  durationMs?: number
  /** Shown in a dock pane: the run is cancelled and forgotten once no pane shows it. */
  inDock: boolean
}

export const MAX_OUTPUT = 1_000_000

interface RunsState {
  runs: Record<string, CommandRun>
}

export const useCommandRuns = create<RunsState>(() => ({ runs: {} }))

const controllers = new Map<string, AbortController>()

function patchRun(id: string, fn: (r: CommandRun) => Partial<CommandRun>) {
  useCommandRuns.setState((s) => {
    const r = s.runs[id]
    if (!r) return s
    return { runs: { ...s.runs, [id]: { ...r, ...fn(r) } } }
  })
}

/** Appends a chunk, merging it into the previous one of the same stream, keeping the last MAX_OUTPUT characters. */
export function appendOutput(r: Pick<CommandRun, 'output' | 'dropped'>, chunk: OutputChunk): Pick<CommandRun, 'output' | 'dropped'> {
  const output = r.output.slice()
  const last = output[output.length - 1]
  if (last && last.stderr === chunk.stderr) output[output.length - 1] = { ...last, text: last.text + chunk.text }
  else output.push(chunk)
  let total = output.reduce((n, c) => n + c.text.length, 0)
  let dropped = r.dropped
  while (total > MAX_OUTPUT && output.length) {
    const over = total - MAX_OUTPUT
    const first = output[0]
    if (first.text.length <= over) {
      output.shift()
      total -= first.text.length
      dropped += first.text.length
    } else {
      output[0] = { ...first, text: first.text.slice(over) }
      total -= over
      dropped += over
    }
  }
  return { output, dropped }
}

export interface StartedRun {
  id: string
  /** Resolves when the run ended (any state). */
  done: Promise<CommandRun>
}

/** Starts a command on one resource. `confirmName` is the typed name in a Protected Context. */
/** A slot limiter: resolves with a release function once a slot is free. */
export function limiter(max: number): () => Promise<() => void> {
  let used = 0
  const waiting: Array<() => void> = []
  const release = () => {
    used--
    waiting.shift()?.()
  }
  return () =>
    new Promise((resolve) => {
      const take = () => {
        used++
        resolve(release)
      }
      if (used < max) take()
      else waiting.push(take)
    })
}

export interface RunOpts {
  inDock: boolean
  /** Waits for a slot before starting (several resources at once). */
  acquire?: () => Promise<() => void>
}

/** Starts a custom command on one resource. `confirmName` is the typed name in a Protected Context. */
export function startRun(target: SelRef, cmd: Command, confirmName: string, opts: RunOpts): StartedRun {
  return startStreamRun(target, { commandId: cmd.id, label: cmd.label }, (signal) => api().commands.runCommand({ ref: makeRef(target.context, target.kind, target.namespace, target.name, target.uid), commandId: cmd.id, confirmName }, { signal }), opts)
}

/**
 * Starts a run from any stream of RunCommandEvents: a custom command, or a native operation that
 * reports the same way (a Node drain).
 */
export function startStreamRun(
  target: SelRef,
  meta: { commandId: string; label: string },
  open: (signal: AbortSignal) => AsyncIterable<RunCommandEvent>,
  opts: RunOpts,
): StartedRun {
  const cmd = { id: meta.commandId, label: meta.label }
  const id = uid('run')
  const ac = new AbortController()
  controllers.set(id, ac)
  const run: CommandRun = {
    id,
    commandId: cmd.id,
    label: cmd.label,
    target,
    argv: [],
    output: [],
    dropped: 0,
    state: opts.acquire ? 'queued' : 'running',
    startedAt: Date.now(),
    inDock: opts.inDock,
  }
  useCommandRuns.setState((s) => ({ runs: { ...s.runs, [id]: run } }))
  // The last state, also once the run was forgotten (its pane closed) before it ended.
  let last = run
  const update = (fn: (r: CommandRun) => Partial<CommandRun>) => {
    last = { ...last, ...fn(useCommandRuns.getState().runs[id] ?? last) }
    patchRun(id, () => last)
  }
  const done = (async () => {
    let exited = false
    const release = opts.acquire ? await opts.acquire() : undefined
    try {
      if (ac.signal.aborted) throw new Error('cancelled')
      if (release) update(() => ({ state: 'running', startedAt: Date.now() }))
      const stream = open(ac.signal)
      for await (const ev of stream) {
        switch (ev.event.case) {
          case 'started': {
            const argv = ev.event.value.argv
            update(() => ({ argv }))
            break
          }
          case 'output': {
            const chunk = { text: ev.event.value.text, stderr: ev.event.value.stderr }
            update((r) => appendOutput(r, chunk))
            break
          }
          case 'exit': {
            const { code, error, durationMs } = ev.event.value
            exited = true
            update(() => ({
              state: error === 'cancelled' ? 'cancelled' : code === 0 && !error ? 'ok' : 'failed',
              code,
              error: error || undefined,
              durationMs: Number(durationMs),
            }))
            break
          }
        }
      }
      if (!exited) update((r) => ({ state: 'failed', error: 'the Backend ended the run without an exit status', durationMs: Date.now() - r.startedAt }))
    } catch (e) {
      const cancelled = ac.signal.aborted
      update((r) => ({ state: cancelled ? 'cancelled' : 'failed', error: cancelled ? 'cancelled' : errorMessage(e), durationMs: Date.now() - r.startedAt }))
    } finally {
      controllers.delete(id)
      release?.()
    }
    return last
  })()
  return { id, done }
}

/** Stops a running command (the Backend sends SIGTERM, then SIGKILL after 5s). */
export function cancelRun(id: string) {
  controllers.get(id)?.abort()
}

/** Cancels and drops runs. */
export function forgetRuns(ids: string[]) {
  ids.forEach(cancelRun)
  useCommandRuns.setState((s) => {
    const runs = { ...s.runs }
    ids.forEach((i) => delete runs[i])
    return { runs }
  })
}

/** Run ids shown by dock panes, in every Tab. */
function dockRunIds(): Set<string> {
  const ids = new Set<string>()
  for (const t of useTabs.getState().tabs) for (const p of t.dock.panes) if (p.type === 'command') for (const r of p.opts.runs) ids.add(r)
  return ids
}

/**
 * Cancels and forgets dock runs once no dock pane shows them (the pane was closed, or its Tab).
 * Returns the unsubscribe function.
 */
export function startRunsGc(): () => void {
  return useTabs.subscribe(() => {
    const shown = dockRunIds()
    const gone = Object.values(useCommandRuns.getState().runs)
      .filter((r) => r.inDock && !shown.has(r.id))
      .map((r) => r.id)
    if (gone.length) forgetRuns(gone)
  })
}
