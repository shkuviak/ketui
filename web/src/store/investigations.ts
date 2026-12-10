import { create } from 'zustand'
import { uid } from '@/lib/utils'
import type { KindId } from '@/lib/k8s'

/**
 * Investigation journal (US-19): while an Investigation is running, what I do in KETUI is
 * recorded with its time and Context (pages, actions, commands, edits), next to the notes and the
 * evidence I pin. It exports as Markdown for the incident writeup or the support ticket.
 */

export type EntryKind = 'start' | 'stop' | 'page' | 'action' | 'command' | 'edit' | 'note' | 'pin'

/** The resource an entry is about. */
export interface EntryRef {
  context: string
  kind: KindId
  namespace: string
  name: string
}

export interface Entry {
  id: string
  at: number
  kind: EntryKind
  /** One line: "Restarted deployment/api", "Opened Pods in payments". */
  text: string
  ref?: EntryRef
  /** Failed actions and commands are recorded too. */
  ok?: boolean
  /** The equivalent command line (kubectl, or the custom command's argv). */
  command?: string
  /** A block shown under the entry: output, diff, pinned fields. */
  detail?: string
  /** `detail`'s language for the Markdown code fence ('diff', 'yaml', 'text'). */
  lang?: string
}

export interface Investigation {
  id: string
  title: string
  /** A ticket id taken from the title's first word (`SUP-1234 payments 502s`). */
  ticket?: string
  startedAt: number
  endedAt?: number
  entries: Entry[]
}

export const MAX_ENTRIES = 1000
export const MAX_DETAIL = 4000
export const MAX_INVESTIGATIONS = 30

interface State {
  list: Investigation[]
  /** The running investigation's id, if any (at most one runs). */
  active: string | null
}

export const useInvestigations = create<State>(() => ({ list: [], active: null }))

const TICKET = /^[A-Z][A-Z0-9]+-\d+$/

/** `SUP-1234 payments 502s` → ticket SUP-1234, title "payments 502s" (the id alone stays the title). */
export function parseTitle(input: string): { title: string; ticket?: string } {
  const words = input.trim().split(/\s+/).filter(Boolean)
  if (words.length && TICKET.test(words[0])) return { ticket: words[0], title: words.slice(1).join(' ') || words[0] }
  return { title: words.join(' ') || 'Investigation' }
}

/** Keeps the end of long output (where errors usually are). */
export function clip(text: string, max = MAX_DETAIL): string {
  if (text.length <= max) return text
  return `… (${text.length - max} characters cut)\n${text.slice(-max)}`
}

export function activeInvestigation(s: State = useInvestigations.getState()): Investigation | undefined {
  return s.active ? s.list.find((i) => i.id === s.active) : undefined
}

function patch(id: string, fn: (i: Investigation) => Investigation) {
  useInvestigations.setState((s) => ({ list: s.list.map((i) => (i.id === id ? fn(i) : i)) }))
}

function entry(e: Omit<Entry, 'id' | 'at'> & { at?: number }): Entry {
  return { ...e, id: uid(), at: e.at ?? Date.now(), ...(e.detail !== undefined ? { detail: clip(e.detail) } : {}) }
}

export const journal = {
  /** Starts an investigation (stopping a running one). */
  start(input: string, at = Date.now()): Investigation {
    if (useInvestigations.getState().active) journal.stop(at)
    const { title, ticket } = parseTitle(input)
    const inv: Investigation = { id: uid(), title, ...(ticket ? { ticket } : {}), startedAt: at, entries: [entry({ kind: 'start', text: `Started “${title}”`, at })] }
    useInvestigations.setState((s) => ({ list: [inv, ...s.list].slice(0, MAX_INVESTIGATIONS), active: inv.id }))
    return inv
  },

  stop(at = Date.now()) {
    const inv = activeInvestigation()
    if (!inv) return
    patch(inv.id, (i) => ({ ...i, endedAt: at, entries: [...i.entries, entry({ kind: 'stop', text: 'Stopped', at })] }))
    useInvestigations.setState({ active: null })
  },

  /** Adds an entry to the running investigation; does nothing when none runs. */
  record(e: Omit<Entry, 'id' | 'at'> & { at?: number }): boolean {
    const inv = activeInvestigation()
    if (!inv) return false
    patch(inv.id, (i) => ({ ...i, entries: [...i.entries, entry(e)].slice(-MAX_ENTRIES) }))
    return true
  },

  note(text: string): boolean {
    const t = text.trim()
    return !!t && journal.record({ kind: 'note', text: t })
  },

  removeEntry(invId: string, entryId: string) {
    patch(invId, (i) => ({ ...i, entries: i.entries.filter((e) => e.id !== entryId) }))
  },

  remove(invId: string) {
    useInvestigations.setState((s) => ({ list: s.list.filter((i) => i.id !== invId), active: s.active === invId ? null : s.active }))
  },

  rename(invId: string, input: string) {
    const { title, ticket } = parseTitle(input)
    patch(invId, (i) => ({ ...i, title, ticket }))
  },

  hydrate(list: Investigation[], active: string | null) {
    useInvestigations.setState({ list, active: active && list.some((i) => i.id === active) ? active : null })
  },
}

/** Whether an investigation is running (recorders check it before building entries). */
export function recording(): boolean {
  return !!useInvestigations.getState().active
}
