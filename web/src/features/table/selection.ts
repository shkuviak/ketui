import { create } from 'zustand'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { summaryKey } from '@/lib/k8s'

/**
 * The Selection of one Pane (GLOSSARY "Selection"): the rows marked for a bulk
 * action, keyed by row id (`summaryKey`: Context plus uid). Separate from the
 * cursor row (`Tab.selection`); while nothing is marked, actions apply to the
 * cursor row as before.
 */
export interface SelectionState {
  /** What the Pane shows (its watch key). A different value clears the Selection. */
  content: string | null
  marked: ReadonlySet<string>
  /** Row a Shift-range starts from. */
  anchor: string | null
  /** Marked rows before the current Shift-range started (so a range can shrink again). */
  base: ReadonlySet<string> | null
}

export type SelectionAction =
  /** Flip one row (Space, Ctrl/⌘+click). */
  | { type: 'toggle'; id: string }
  /** Extend a range from the anchor (or `from`, when there is none) to `to`, over `rows` in display order (Shift+↑/↓, Shift+click). */
  | { type: 'extend'; rows: readonly string[]; from: string; to: string }
  /** Mark exactly `rows` (Ctrl+A: every row matching the filter). */
  | { type: 'all'; rows: readonly string[] }
  | { type: 'clear' }
  /** Drop rows that no longer exist (live updates). */
  | { type: 'prune'; exists: (id: string) => boolean }
  /** The Pane's content changed (other kind / relation / namespace): clear. */
  | { type: 'content'; content: string | null }

const EMPTY: ReadonlySet<string> = new Set()

export function emptySelection(content: string | null = null): SelectionState {
  return { content, marked: EMPTY, anchor: null, base: null }
}

export function selectionReduce(s: SelectionState, a: SelectionAction): SelectionState {
  switch (a.type) {
    case 'toggle': {
      const marked = new Set(s.marked)
      if (marked.has(a.id)) marked.delete(a.id)
      else marked.add(a.id)
      return { ...s, marked, anchor: a.id, base: null }
    }
    case 'extend': {
      let anchor = s.anchor
      let base = s.base
      if (anchor === null || !a.rows.includes(anchor)) {
        anchor = a.from
        base = s.marked
      }
      base ??= s.marked
      const i = a.rows.indexOf(anchor)
      const j = a.rows.indexOf(a.to)
      if (i < 0 || j < 0) return s
      const marked = new Set(base)
      for (let k = Math.min(i, j); k <= Math.max(i, j); k++) marked.add(a.rows[k])
      return { ...s, marked, anchor, base }
    }
    case 'all':
      return { ...s, marked: new Set(a.rows), anchor: null, base: null }
    case 'clear':
      return s.marked.size === 0 && s.anchor === null ? s : { ...s, marked: EMPTY, anchor: null, base: null }
    case 'prune': {
      let gone = false
      for (const id of s.marked) {
        if (!a.exists(id)) {
          gone = true
          break
        }
      }
      if (!gone) return s
      const marked = new Set([...s.marked].filter(a.exists))
      const base = s.base ? new Set([...s.base].filter(a.exists)) : null
      return { ...s, marked, base, anchor: s.anchor && a.exists(s.anchor) ? s.anchor : null }
    }
    case 'content':
      return s.content === a.content ? s : emptySelection(a.content)
  }
}

/** Row id shared by the table, the feed and the Selection: the resource's `summaryKey`. */
export const rowId: (s: Summary) => string = summaryKey

// ---------- store: one Selection per Pane (`tabId|paneId`) ----------

export const useSelections = create<Record<string, SelectionState | undefined>>(() => ({}))

export function selectionKey(tabId: string, paneId: string) {
  return `${tabId}|${paneId}`
}

export function dispatchSelection(key: string, a: SelectionAction) {
  const cur = useSelections.getState()[key] ?? emptySelection()
  const next = selectionReduce(cur, a)
  if (next !== cur) useSelections.setState({ [key]: next })
}

export function getSelection(key: string): SelectionState {
  return useSelections.getState()[key] ?? emptySelection()
}

/** Marked rows of a Pane (an empty set when nothing is marked). */
export function useMarked(key: string): ReadonlySet<string> {
  return useSelections((s) => s[key]?.marked ?? EMPTY)
}

/** Number of marked rows in a Pane (status bar). */
export function useMarkedCount(key: string): number {
  return useSelections((s) => s[key]?.marked.size ?? 0)
}
