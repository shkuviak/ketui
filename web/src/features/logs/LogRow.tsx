import { memo, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { parseAnsi, spanCss, type AnsiSpan } from './ansi'
import type { LogEntry } from './useLogStream'
import { sourceColor } from './sourceColor'

function formatTs(ts: string): string {
  // 2026-12-08T20:39:34.123456789Z → 20:39:34.123
  const m = /T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?/.exec(ts)
  if (!m) return ts
  return `${m[1]}.${(m[2] ?? '000').padEnd(3, '0')}`
}

/** Splits ANSI spans at the (case-insensitive) occurrences of `query`. */
function highlight(spans: AnsiSpan[], plain: string, query: string, current: boolean): ReactNode[] {
  const ranges: Array<[number, number]> = []
  if (query) {
    let i = plain.indexOf(query)
    while (i >= 0) {
      ranges.push([i, i + query.length])
      i = plain.indexOf(query, i + Math.max(1, query.length))
    }
  }
  const out: ReactNode[] = []
  let pos = 0
  let ri = 0
  let key = 0
  for (const s of spans) {
    const css = spanCss(s.style)
    let start = 0
    const len = s.text.length
    while (start < len) {
      const abs = pos + start
      while (ri < ranges.length && ranges[ri][1] <= abs) ri++
      const r = ranges[ri]
      if (r && r[0] <= abs) {
        const end = Math.min(len, r[1] - pos)
        out.push(
          <mark
            key={key++}
            style={css}
            className={cn('rounded-[2px] text-inherit', current ? 'bg-warning/70 text-fg' : 'bg-warning/30')}
          >
            {s.text.slice(start, end)}
          </mark>,
        )
        start = end
      } else {
        const end = r ? Math.min(len, r[0] - pos) : len
        const text = s.text.slice(start, end)
        out.push(css ? (
          <span key={key++} style={css}>
            {text}
          </span>
        ) : (
          text
        ))
        start = end
      }
    }
    pos += len
  }
  return out
}

export const LogRow = memo(function LogRow({
  entry,
  showTs,
  showPod,
  showContainer,
  wrap,
  query,
  current,
}: {
  entry: LogEntry
  showTs: boolean
  showPod: boolean
  showContainer: boolean
  wrap: boolean
  query: string
  current: boolean
}) {
  if (entry.notice) {
    return (
      <div className={cn('flex items-center gap-2 px-3', entry.info ? 'text-accent' : 'text-warning')}>
        <span className="text-2xs uppercase tracking-wide opacity-80">{entry.info ? 'info' : 'notice'}</span>
        <span className="truncate">{entry.text}</span>
      </div>
    )
  }
  const spans = parseAnsi(entry.text)
  return (
    <div className={cn('flex gap-2 px-3 hover:bg-row-hover', current && 'bg-accent-soft', wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre')}>
      {showTs && (
        <span className="shrink-0 select-none text-fg-subtle" title={entry.timestamp}>
          {entry.timestamp ? formatTs(entry.timestamp) : '            '}
        </span>
      )}
      {showPod && entry.pod && (
        <span className="shrink-0 select-none truncate" style={{ color: sourceColor(entry.pod), maxWidth: '22ch' }} title={entry.pod}>
          {entry.pod}
        </span>
      )}
      {showContainer && entry.container && (
        <span className="shrink-0 select-none" style={{ color: sourceColor('c:' + entry.container) }}>
          [{entry.container}]
        </span>
      )}
      <span className="min-w-0 flex-1">{highlight(spans, entry.plain, query, current)}</span>
    </div>
  )
})
