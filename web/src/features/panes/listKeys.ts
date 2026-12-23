import type { BindingSpec } from '@/keys/keys'
import { dispatchSelection } from '@/features/table/selection'
import { clamp } from '@/lib/utils'

/** The row `delta` away from the cursor, within the list. Without a cursor, moving starts from the edge. */
export function rowAt<T>(rows: readonly T[], cursor: number, delta: number): T | undefined {
  const base = cursor < 0 ? (delta > 0 ? -1 : rows.length) : cursor
  return rows[clamp(base + delta, 0, rows.length - 1)]
}

export interface ListKeysOptions<T> {
  rows: readonly T[]
  /** Index of the cursor row; -1 = none. */
  cursor: number
  /** Puts the cursor where the user asks. */
  choose: (row: T) => void
  /** Pane scope (`pane:<tab>:<pane>`), to measure a page of rows. */
  scope: string
  rowHeight: number
  filterRef: React.RefObject<HTMLInputElement | null>
  filter: string
  clearFilter: () => void
  labels: { next: string; prev: string; first: string; last: string; filter: string }
}

/** The keys of every list Pane: move, page, first/last, `/` focuses the filter and Esc clears it. */
export function listKeys<T>(o: ListKeysOptions<T>): { move: (delta: number) => void; bindings: BindingSpec[] } {
  const move = (delta: number) => {
    const row = rowAt(o.rows, o.cursor, delta)
    if (row !== undefined) o.choose(row)
  }
  const page = () => {
    const el = document.querySelector(`[data-pane="${o.scope}"] [role=grid]`)
    return Math.max(1, Math.floor(((el?.clientHeight ?? 400) - o.rowHeight) / o.rowHeight) - 1)
  }
  const bindings: BindingSpec[] = [
    { keys: ['j', 'arrowdown'], description: o.labels.next, group: 'Navigation', handler: () => move(1) },
    { keys: ['k', 'arrowup'], description: o.labels.prev, group: 'Navigation', handler: () => move(-1) },
    { keys: ['pagedown'], description: 'Page down', group: 'Navigation', handler: () => move(page()) },
    { keys: ['pageup'], description: 'Page up', group: 'Navigation', handler: () => move(-page()) },
    { keys: ['home'], description: o.labels.first, group: 'Navigation', handler: () => move(-o.rows.length) },
    { keys: ['end', 'G'], description: o.labels.last, group: 'Navigation', handler: () => move(o.rows.length) },
    {
      keys: ['/'],
      description: o.labels.filter,
      group: 'Pane',
      handler: () => {
        o.filterRef.current?.focus()
        o.filterRef.current?.select()
      },
    },
    {
      keys: ['escape'],
      description: 'Clear filter',
      group: 'Pane',
      hidden: true,
      handler: () => {
        if (!o.filter) return false
        o.clearFilter()
      },
    },
  ]
  return { move, bindings }
}

/** The keys that mark rows (a Pane's Selection). Bind them after `listKeys`: Esc then clears the Selection first. */
export function markKeys(o: { selKey: string; marked: ReadonlySet<string>; ids: () => string[]; cursorId: string | undefined; move: (delta: number) => void }): BindingSpec[] {
  return [
    {
      keys: [' '],
      description: 'Mark / unmark row, then next',
      group: 'Selection',
      handler: () => {
        if (!o.cursorId) return
        dispatchSelection(o.selKey, { type: 'toggle', id: o.cursorId })
        o.move(1)
      },
    },
    { keys: ['ctrl+a', 'meta+a'], description: 'Select all (filtered) rows', group: 'Selection', handler: () => dispatchSelection(o.selKey, { type: 'all', rows: o.ids() }) },
    {
      keys: ['escape'],
      description: 'Clear the Selection',
      group: 'Selection',
      hidden: !o.marked.size,
      handler: () => {
        if (!o.marked.size) return false
        dispatchSelection(o.selKey, { type: 'clear' })
      },
    },
  ]
}
