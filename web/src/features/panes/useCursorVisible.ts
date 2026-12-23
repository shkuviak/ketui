import { useLayoutEffect, useRef } from 'react'

/** Height of a list's sticky column header (px), which covers the top of the scrolled area. */
export const LIST_HEADER_HEIGHT = 26

/**
 * Keeps the cursor row of a list in view, scrolling no more than needed: when the cursor moves, and when
 * the list gets shorter (a panel opens) while the row was in view. The list scrolls in `ref`, with a
 * sticky header of `LIST_HEADER_HEIGHT` above rows of one height.
 */
export function useCursorVisible(ref: React.RefObject<HTMLElement | null>, index: number, rowHeight: number) {
  const cursor = useRef(index)
  const shown = index >= 0
  useLayoutEffect(() => {
    cursor.current = index
    if (ref.current && index >= 0) reveal(ref.current, index, rowHeight)
  }, [ref, index, rowHeight])
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !shown) return
    let height = el.clientHeight
    const ro = new ResizeObserver(() => {
      const was = height
      height = el.clientHeight
      // Back from no room at all (a hidden Tab, a maximised dock): there was nothing to leave in place.
      if (!hasRoom(was, rowHeight) || offBy(el, cursor.current, rowHeight, was) === 0) reveal(el, cursor.current, rowHeight)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, shown, rowHeight])
}

/** How far to scroll for a row to be wholly in view, in a list of that height: 0 when it is. */
function offBy(el: HTMLElement, index: number, rowHeight: number, height: number): number {
  const above = index * rowHeight - el.scrollTop // the header covers as much as it takes before the rows
  if (above < 0) return above
  return Math.max(0, LIST_HEADER_HEIGHT + (index + 1) * rowHeight - (el.scrollTop + height))
}

/** Whether a list of that height can show a row. */
const hasRoom = (height: number, rowHeight: number) => height >= LIST_HEADER_HEIGHT + rowHeight

function reveal(el: HTMLElement, index: number, rowHeight: number) {
  if (!hasRoom(el.clientHeight, rowHeight)) return
  const by = offBy(el, index, rowHeight, el.clientHeight)
  if (by) el.scrollTop += by
}
