import { useEffect, useMemo, useRef } from 'react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { clamp } from '@/lib/utils'
import { resourceKey, sameKind } from '@/lib/k8s'
import type { SelRef } from '@/store/tabs'
import { selFromSummary } from '@/features/actions/navigate'
import { rowId } from '@/features/table/selection'

function matchSel(s: Summary, sel: SelRef | undefined) {
  if (!sel || s.ref?.context !== sel.context) return false
  if (sel.uid && s.ref?.uid) return s.ref.uid === sel.uid
  return s.ref?.name === sel.name && (s.ref?.namespace ?? '') === sel.namespace && sameKind(s.ref?.kind, sel.kind)
}

export interface RowCursorOptions {
  /** Rows in display order (filtered and sorted). */
  rows: Summary[]
  /** Every row is there; otherwise some are still to come. */
  complete: boolean
  selected: SelRef | undefined
  onSelect: (sel: SelRef | undefined) => void
  /** Put the cursor on a row even when the Pane isn't focused. */
  autoSelect: boolean
  focused: boolean
  /** Whether the filter hides the selected resource (it exists, but has no row). */
  hidden: (sel: SelRef) => boolean
  filter: string
}

/**
 * The cursor of a resource list, which is its Pane's selection: it follows its resource as rows move,
 * goes to a neighbour when it vanished and, while the list loads, stays on the first row until the user
 * takes over (`choose`, or by leaving the Pane).
 */
export function useRowCursor(o: RowCursorOptions): { index: number; row: Summary | undefined; choose: (s: Summary) => void } {
  const { rows, complete, selected, onSelect, autoSelect, focused, hidden, filter } = o
  const lastIdx = useRef(0)
  // Row index by key, built once per row set: moving the cursor is O(1). A selection by name (drill-in
  // before the uid is known) falls back to a scan.
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [rowId(r), i])), [rows])
  const index = useMemo(() => {
    if (!selected) return -1
    const i = selected.uid ? indexOf.get(resourceKey(selected)) : undefined
    return i ?? rows.findIndex((r) => matchSel(r, selected))
  }, [rows, indexOf, selected])
  if (index >= 0) lastIdx.current = index
  const row = index >= 0 ? rows[index] : undefined

  // The row the cursor was put on before every row was there.
  const provisional = useRef<string | null>(null)
  useEffect(() => {
    if (row) {
      const follows = focused && provisional.current === rowId(row)
      const cursor = follows ? rows[0] : row
      provisional.current = follows && !complete ? rowId(cursor) : null
      if (cursor !== row || (selected && !selected.uid && cursor.ref?.uid)) onSelect(selFromSummary(cursor))
      return
    }
    if (!rows.length) {
      if (complete && selected && autoSelect && !filter) onSelect(undefined)
      return
    }
    if (!complete && selected && !hidden(selected)) return // its row may still arrive
    if (!autoSelect && !focused) return
    const cursor = rows[complete ? clamp(lastIdx.current, 0, rows.length - 1) : 0]
    provisional.current = complete ? null : rowId(cursor)
    onSelect(selFromSummary(cursor))
  }, [row, rows, complete, hidden, autoSelect, focused, selected, onSelect, filter])

  const choose = (s: Summary) => {
    provisional.current = null
    onSelect(selFromSummary(s))
  }
  return { index, row, choose }
}
