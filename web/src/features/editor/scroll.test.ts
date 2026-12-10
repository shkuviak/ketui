import { describe, expect, it } from 'vitest'
import { cursorLineOnEnter, nextScroll, type ScrollState } from './scroll'

describe('cursorLineOnEnter (Enter after scrolling with the pane keys)', () => {
  it('moves an off-screen cursor to the first visible line', () => {
    expect(cursorLineOnEnter(1, 34, 50)).toBe(34)
    expect(cursorLineOnEnter(80, 34, 50)).toBe(34)
  })
  it('keeps a cursor that is in view', () => {
    expect(cursorLineOnEnter(40, 34, 50)).toBe(40)
  })
  it('skips a half-hidden top line', () => {
    expect(cursorLineOnEnter(1, 34, 50, false)).toBe(35)
    expect(cursorLineOnEnter(34, 34, 50, false)).toBe(35)
  })
})

// 100 lines of 20px in a 200px view: max scroll 1800.
const at = (top: number, left = 0): ScrollState => ({ top, left, height: 2000, view: 200, lineHeight: 20 })

describe('nextScroll (YAML/edit pane keys outside the editor)', () => {
  it('moves one line, clamped to the content', () => {
    expect(nextScroll(at(0), 'line-down').top).toBe(20)
    expect(nextScroll(at(0), 'line-up').top).toBe(0)
    expect(nextScroll(at(1800), 'line-down').top).toBe(1800)
  })

  it('pages by the view less one line of overlap', () => {
    expect(nextScroll(at(0), 'page-down').top).toBe(180)
    expect(nextScroll(at(100), 'page-up').top).toBe(0)
    expect(nextScroll(at(1700), 'page-down').top).toBe(1800)
  })

  it('jumps to either end', () => {
    expect(nextScroll(at(900, 40), 'top')).toEqual({ top: 0, left: 0 })
    expect(nextScroll(at(0, 40), 'bottom')).toEqual({ top: 1800, left: 40 })
  })

  it('scrolls sideways for long lines, never left of 0', () => {
    expect(nextScroll(at(0), 'right').left).toBe(80)
    expect(nextScroll(at(0, 40), 'left').left).toBe(0)
  })

  it('does nothing when the file fits in the view', () => {
    const s = { top: 0, left: 0, height: 100, view: 200, lineHeight: 20 }
    expect(nextScroll(s, 'line-down').top).toBe(0)
    expect(nextScroll(s, 'bottom').top).toBe(0)
  })
})
