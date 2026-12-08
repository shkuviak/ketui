import type { ITheme } from '@xterm/xterm'

let ctx: CanvasRenderingContext2D | null | undefined

/** Converts any CSS colour (incl. oklch) to #rrggbb / rgba() that xterm understands. */
export function toXtermColor(css: string, fallback: string): string {
  const v = css.trim()
  if (!v) return fallback
  if (/^#|^rgb/.test(v)) return v
  if (ctx === undefined) {
    try {
      ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    } catch {
      ctx = null
    }
  }
  if (!ctx) return fallback
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillStyle = fallback
  ctx.fillStyle = v
  ctx.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
  if (a === 255) return `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`
  return `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`
}

/** Builds an xterm theme from the app's CSS design tokens. */
export function xtermThemeFromCss(dark: boolean): ITheme {
  const cs = getComputedStyle(document.documentElement)
  const v = (name: string, fb: string) => toXtermColor(cs.getPropertyValue(name), fb)
  const bg = v('--bg', dark ? '#16161a' : '#fdfdfd')
  const fg = v('--fg', dark ? '#ececf1' : '#2a2a30')
  return {
    background: bg,
    foreground: fg,
    cursor: v('--accent', '#6366f1'),
    cursorAccent: bg,
    selectionBackground: dark ? 'rgba(129,140,248,0.35)' : 'rgba(99,102,241,0.22)',
    black: dark ? '#3f3f46' : '#3f3f46',
    red: dark ? '#f2555a' : '#d4343a',
    green: dark ? '#3dd68c' : '#1f8a55',
    yellow: dark ? '#f5d90a' : '#a27c00',
    blue: dark ? '#60a5fa' : '#2f6fd0',
    magenta: dark ? '#c084fc' : '#9333ea',
    cyan: dark ? '#22d3ee' : '#0e8a9a',
    white: dark ? '#d4d4d8' : '#71717a',
    brightBlack: dark ? '#71717a' : '#52525b',
    brightRed: dark ? '#ff7b80' : '#e5484d',
    brightGreen: dark ? '#6ee7b7' : '#30a46c',
    brightYellow: dark ? '#fde047' : '#b8860b',
    brightBlue: dark ? '#93c5fd' : '#3e8ee0',
    brightMagenta: dark ? '#d8b4fe' : '#a855f7',
    brightCyan: dark ? '#67e8f9' : '#0ea5b7',
    brightWhite: dark ? '#fafafa' : '#27272a',
  }
}
