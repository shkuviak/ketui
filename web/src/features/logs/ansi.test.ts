import { describe, expect, it } from 'vitest'
import { ANSI16, color256, parseAnsi, stripAnsi } from './ansi'

describe('parseAnsi', () => {
  it('returns one plain span without escapes', () => {
    expect(parseAnsi('hello')).toEqual([{ text: 'hello', style: {} }])
    expect(parseAnsi('')).toEqual([])
  })

  it('handles 16 colours and reset', () => {
    const spans = parseAnsi('\x1b[32mINFO\x1b[0m started')
    expect(spans).toEqual([
      { text: 'INFO', style: { fg: ANSI16[2] } },
      { text: ' started', style: {} },
    ])
  })

  it('handles bright, bold, bg and combined params', () => {
    const [s] = parseAnsi('\x1b[1;91;44mX')
    expect(s.style).toEqual({ bold: true, fg: ANSI16[9], bg: ANSI16[4] })
  })

  it('handles 256 and truecolor', () => {
    expect(parseAnsi('\x1b[38;5;196mA')[0].style.fg).toBe(color256(196))
    expect(parseAnsi('\x1b[48;2;10;20;30mB')[0].style.bg).toBe('rgb(10,20,30)')
  })

  it('turns attributes off individually', () => {
    const spans = parseAnsi('\x1b[1;4ma\x1b[22mb\x1b[24mc')
    expect(spans.map((s) => s.style)).toEqual([{ bold: true, underline: true }, { underline: true }, {}])
  })

  it('strips non-SGR escapes', () => {
    expect(parseAnsi('\x1b[2K\x1b[1Gdone\x1b]0;title\x07!')).toEqual([{ text: 'done!', style: {} }])
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red')
  })

  it('merges adjacent spans with the same style', () => {
    expect(parseAnsi('\x1b[31ma\x1b[31mb')).toEqual([{ text: 'ab', style: { fg: ANSI16[1] } }])
  })
})
