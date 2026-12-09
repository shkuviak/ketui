import { useEffect, useMemo, useRef, useState } from 'react'
import type { BindingSpec } from '@/keys/keys'
import { clamp } from '@/lib/utils'
import { sameSel, tabActions, type SelRef, type Tab } from '@/store/tabs'

export interface SelectionListOptions<T> {
  tab: Tab
  /** Rows in display order (filtered and sorted). */
  rows: T[]
  /** Stable row id (several rows may share a resource). */
  idOf: (row: T) => string
  /** The resource a row stands for: it becomes the Tab's selection, so the Linked Panes follow it. */
  selOf: (row: T) => SelRef | undefined
  /** The list holds a complete snapshot: an empty list means nothing, not "not yet". */
  synced: boolean
  /** Pane scope (`pane:<tab>:primary`), to measure a page of rows. */
  scope: string
  rowHeight: number
  filterRef: React.RefObject<HTMLInputElement | null>
  filter: string
  labels: { next: string; prev: string; first: string; last: string; filter: string }
}

/**
 * A Primary view list whose row drives the Linked Panes (the Problems and Timeline views): the
 * selected row, kept valid as rows come and go (a vanished row's neighbour takes over), the Tab's
 * selection kept in step, and the list keys: move, page, first/last, Enter jumps to the resource
 * (drill-in), `/` focuses the filter and Esc clears it.
 */
export function useSelectionList<T>(o: SelectionListOptions<T>) {
  const { tab, rows, idOf, selOf, synced } = o
  const lastIdx = useRef(0)
  // The selected row: its own id, else the Tab's selection (restored state, back from a jump).
  const [selId, setSelId] = useState<string | undefined>()
  const tabSel = tab.selection.primary
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [idOf(r), i])), [rows, idOf])
  const selIdx = useMemo(() => {
    let i = selId ? (indexOf.get(selId) ?? -1) : -1
    if (i < 0 && tabSel) i = rows.findIndex((r) => sameSel(selOf(r), tabSel))
    return i
  }, [rows, indexOf, selId, tabSel, selOf])
  if (selIdx >= 0) lastIdx.current = selIdx
  const selected = selIdx >= 0 ? rows[selIdx] : undefined

  const select = (r: T | undefined) => {
    setSelId(r ? idOf(r) : undefined)
    tabActions.select(tab.id, 'primary', r ? selOf(r) : undefined)
  }

  // Keep a valid selection: the vanished row's neighbour, or nothing when the list is empty.
  useEffect(() => {
    if (selected) {
      const sel = selOf(selected)
      if (sel && !sameSel(sel, tabSel)) tabActions.select(tab.id, 'primary', sel)
      return
    }
    if (!synced) return
    if (!rows.length) {
      if (tabSel) tabActions.select(tab.id, 'primary', undefined)
      return
    }
    const r = rows[clamp(lastIdx.current, 0, rows.length - 1)]
    setSelId(idOf(r))
    tabActions.select(tab.id, 'primary', selOf(r))
  }, [selected, rows, synced, tabSel, tab.id, idOf, selOf])

  const move = (delta: number) => {
    if (!rows.length) return
    const base = selIdx < 0 ? (delta > 0 ? -1 : rows.length) : selIdx
    select(rows[clamp(base + delta, 0, rows.length - 1)])
  }
  const page = () => {
    const el = document.querySelector(`[data-pane="${o.scope}"] [role=grid]`)
    return Math.max(1, Math.floor(((el?.clientHeight ?? 400) - o.rowHeight) / o.rowHeight) - 1)
  }
  const jump = (r: T | undefined) => {
    const sel = r && selOf(r)
    if (sel) tabActions.drillIn(tab.id, sel)
  }

  const bindings: BindingSpec[] = [
    { keys: ['j', 'arrowdown'], description: o.labels.next, group: 'Navigation', handler: () => move(1) },
    { keys: ['k', 'arrowup'], description: o.labels.prev, group: 'Navigation', handler: () => move(-1) },
    { keys: ['pagedown'], description: 'Page down', group: 'Navigation', handler: () => move(page()) },
    { keys: ['pageup'], description: 'Page up', group: 'Navigation', handler: () => move(-page()) },
    { keys: ['home'], description: o.labels.first, group: 'Navigation', handler: () => move(-rows.length) },
    { keys: ['end', 'G'], description: o.labels.last, group: 'Navigation', handler: () => move(rows.length) },
    { keys: ['enter'], description: 'Jump to the resource', group: 'Navigation', handler: () => jump(selected) },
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
        tabActions.setFilter(tab.id, 'primary', '')
      },
    },
  ]

  return { selected, select, jump, bindings }
}
