/** Scroll keys of Monaco panes while the editor isn't focused (pure, no Monaco import). */

export type ScrollMove = 'line-down' | 'line-up' | 'page-down' | 'page-up' | 'top' | 'bottom' | 'left' | 'right'

export interface ScrollState {
  top: number
  left: number
  /** Content height and visible height, in pixels. */
  height: number
  view: number
  lineHeight: number
}

/**
 * The line the cursor takes when the editor is entered (Enter / i) after scrolling with the pane
 * keys: it stays if it is in view, else it goes to the first fully visible line.
 */
export function cursorLineOnEnter(cursor: number, firstVisible: number, lastVisible: number, firstFullyVisible = true): number {
  const first = firstFullyVisible ? firstVisible : Math.min(firstVisible + 1, lastVisible)
  return cursor >= first && cursor <= lastVisible ? cursor : first
}

/** Where a scroll key takes the view: a line, a page (one line of overlap), or an end. */
export function nextScroll(s: ScrollState, move: ScrollMove): { top: number; left: number } {
  const max = Math.max(0, s.height - s.view)
  const page = Math.max(s.lineHeight, s.view - s.lineHeight)
  const clamp = (v: number) => Math.min(max, Math.max(0, v))
  const step = 4 * s.lineHeight
  switch (move) {
    case 'line-down':
      return { top: clamp(s.top + s.lineHeight), left: s.left }
    case 'line-up':
      return { top: clamp(s.top - s.lineHeight), left: s.left }
    case 'page-down':
      return { top: clamp(s.top + page), left: s.left }
    case 'page-up':
      return { top: clamp(s.top - page), left: s.left }
    case 'top':
      return { top: 0, left: 0 }
    case 'bottom':
      return { top: max, left: s.left }
    case 'left':
      return { top: s.top, left: Math.max(0, s.left - step) }
    case 'right':
      return { top: s.top, left: s.left + step }
  }
}
