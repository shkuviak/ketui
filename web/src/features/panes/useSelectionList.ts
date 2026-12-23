import { useEffect, useMemo, useRef, useState } from 'react'
import type { BindingSpec } from '@/keys/keys'
import { clamp } from '@/lib/utils'
import { listKeys, type ListKeysOptions } from './listKeys'
import { sameSel, tabActions, type SelRef, type Tab } from '@/store/tabs'

export interface SelectionListOptions<T> extends Omit<ListKeysOptions<T>, 'cursor' | 'choose' | 'clearFilter' | 'rows'> {
  tab: Tab
  /** Rows in display order (filtered and sorted). */
  rows: T[]
  /** Stable row id (several rows may share a resource). */
  idOf: (row: T) => string
  /** The resource a row stands for: it becomes the Tab's selection, so the Linked Panes follow it. */
  selOf: (row: T) => SelRef | undefined
  /** The list holds a complete snapshot: an empty list means nothing, not "not yet". */
  synced: boolean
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

  const jump = (r: T | undefined) => {
    const sel = r && selOf(r)
    if (sel) tabActions.drillIn(tab.id, sel)
  }

  const { bindings: keys } = listKeys({ ...o, cursor: selIdx, choose: select, clearFilter: () => tabActions.setFilter(tab.id, 'primary', '') })
  const bindings: BindingSpec[] = [...keys, { keys: ['enter'], description: 'Jump to the resource', group: 'Navigation', handler: () => jump(selected) }]

  return { selected, select, jump, bindings }
}
