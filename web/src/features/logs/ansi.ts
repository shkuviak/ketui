import type { CSSProperties } from 'react'

/**
 * Minimal ANSI SGR parser for log lines: 16 / 256 / truecolor fg+bg, bold,
 * dim, italic, underline, inverse and reset. Every other escape sequence
 * (cursor moves, OSC titles, …) is stripped.
 */

export interface AnsiStyle {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
}

export interface AnsiSpan {
  text: string
  style: AnsiStyle
}

// Palette chosen to read well on both light and dark backgrounds.
export const ANSI16 = [
  '#6b7280', // black (rendered as grey so it stays visible on dark bg)
  '#e5484d', // red
  '#30a46c', // green
  '#d9a514', // yellow
  '#3e8ee0', // blue
  '#a855f7', // magenta
  '#0ea5b7', // cyan
  '#a1a1aa', // white
  '#9ca3af', // bright black
  '#f2555a', // bright red
  '#3dd68c', // bright green
  '#f5d90a', // bright yellow
  '#60a5fa', // bright blue
  '#c084fc', // bright magenta
  '#22d3ee', // bright cyan
  '#e4e4e7', // bright white
]

export function color256(n: number): string {
  if (n < 16) return ANSI16[n]
  if (n < 232) {
    const i = n - 16
    const steps = [0, 95, 135, 175, 215, 255]
    const r = steps[Math.floor(i / 36)]
    const g = steps[Math.floor(i / 6) % 6]
    const b = steps[i % 6]
    return `rgb(${r},${g},${b})`
  }
  const v = 8 + (n - 232) * 10
  return `rgb(${v},${v},${v})`
}

// CSI ... final byte, OSC ... BEL/ST, or a lone two-char escape.
// eslint-disable-next-line no-control-regex
const ESC_RE = /\x1b(?:\[([0-9;:?]*)([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

export function hasAnsi(s: string): boolean {
  return s.includes('\x1b')
}

export function stripAnsi(s: string): string {
  if (!hasAnsi(s)) return s
  return s.replace(ESC_RE, '')
}

function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  const codes = params === '' ? [0] : params.split(/[;:]/).map((p) => (p === '' ? 0 : parseInt(p, 10)))
  let s: AnsiStyle = { ...style }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]
    if (c === 0) s = {}
    else if (c === 1) s.bold = true
    else if (c === 2) s.dim = true
    else if (c === 3) s.italic = true
    else if (c === 4) s.underline = true
    else if (c === 7) s.inverse = true
    else if (c === 22) {
      s.bold = false
      s.dim = false
    } else if (c === 23) s.italic = false
    else if (c === 24) s.underline = false
    else if (c === 27) s.inverse = false
    else if (c >= 30 && c <= 37) s.fg = ANSI16[c - 30]
    else if (c >= 90 && c <= 97) s.fg = ANSI16[c - 90 + 8]
    else if (c === 39) s.fg = undefined
    else if (c >= 40 && c <= 47) s.bg = ANSI16[c - 40]
    else if (c >= 100 && c <= 107) s.bg = ANSI16[c - 100 + 8]
    else if (c === 49) s.bg = undefined
    else if (c === 38 || c === 48) {
      const mode = codes[i + 1]
      let col: string | undefined
      if (mode === 5 && i + 2 < codes.length) {
        col = color256(codes[i + 2])
        i += 2
      } else if (mode === 2 && i + 4 < codes.length) {
        col = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`
        i += 4
      } else {
        i = codes.length
      }
      if (col) {
        if (c === 38) s.fg = col
        else s.bg = col
      }
    }
  }
  // Normalise falsy flags away so styles compare cleanly.
  for (const k of Object.keys(s) as (keyof AnsiStyle)[]) if (s[k] === false || s[k] === undefined) delete s[k]
  return s
}

/** Splits a line into styled spans. Lines without ESC return a single plain span. */
export function parseAnsi(input: string): AnsiSpan[] {
  if (!hasAnsi(input)) return input ? [{ text: input, style: {} }] : []
  const out: AnsiSpan[] = []
  let style: AnsiStyle = {}
  let last = 0
  ESC_RE.lastIndex = 0
  let m: RegExpExecArray | null
  const push = (text: string) => {
    if (!text) return
    const prev = out[out.length - 1]
    if (prev && JSON.stringify(prev.style) === JSON.stringify(style)) prev.text += text
    else out.push({ text, style })
  }
  while ((m = ESC_RE.exec(input))) {
    push(input.slice(last, m.index))
    last = ESC_RE.lastIndex
    if (m[2] === 'm' && m[1] !== undefined && !m[1].startsWith('?')) style = applySgr(style, m[1])
  }
  push(input.slice(last))
  return out
}

export function spanCss(style: AnsiStyle): CSSProperties | undefined {
  if (!style.fg && !style.bg && !style.bold && !style.dim && !style.italic && !style.underline && !style.inverse) return undefined
  const css: CSSProperties = {}
  let fg = style.fg
  let bg = style.bg
  if (style.inverse) {
    ;[fg, bg] = [bg ?? 'var(--bg)', fg ?? 'var(--fg)']
  }
  if (fg) css.color = fg
  if (bg) css.backgroundColor = bg
  if (style.bold) css.fontWeight = 600
  if (style.dim) css.opacity = 0.6
  if (style.italic) css.fontStyle = 'italic'
  if (style.underline) css.textDecoration = 'underline'
  return css
}
