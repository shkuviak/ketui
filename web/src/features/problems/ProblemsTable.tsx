import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { Health, type Problem } from '@/gen/ketui/v1/types_pb'
import { HealthDot } from '@/components/HealthDot'
import { fuzzyIndices } from '@/lib/fuzzy'
import { formatAge, tsToMs } from '@/lib/time'
import { useAgeClock } from '@/lib/clock'
import { cn } from '@/lib/utils'
import type { SortSpec } from '@/store/tabs'
import { problemId } from './problems'

export const PROBLEM_ROW_HEIGHT = 26

interface Col {
  id: string
  title: string
  /** CSS grid track. */
  track: string
  align?: 'right'
  /** Hidden below this table width (px). */
  minWidth?: number
}

const COLS: Col[] = [
  { id: 'severity', title: '', track: '14px' },
  { id: 'kind', title: 'Kind', track: '88px', minWidth: 700 },
  { id: 'namespace', title: 'Namespace', track: 'minmax(72px,112px)', minWidth: 720 },
  { id: 'name', title: 'Name', track: 'minmax(150px,1.6fr)' },
  { id: 'reason', title: 'Reason', track: 'minmax(92px,168px)' },
  { id: 'message', title: 'Message', track: 'minmax(80px,2fr)' },
  { id: 'since', title: 'Since', track: '52px', align: 'right' },
  { id: 'count', title: 'Count', track: '44px', align: 'right', minWidth: 600 },
]

function useWidth(ref: React.RefObject<HTMLElement | null>) {
  const [w, setW] = useState(1000)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver((e) => setW(e[0].contentRect.width))
    ro.observe(el)
    setW(el.clientWidth || 1000)
    return () => ro.disconnect()
  }, [ref])
  return w
}


function Highlight({ text, query }: { text: string; query: string }) {
  const idx = useMemo(() => (query ? new Set(fuzzyIndices(query, text)) : null), [query, text])
  if (!idx || idx.size === 0) return <>{text}</>
  return (
    <>
      {[...text].map((ch, i) =>
        idx.has(i) ? (
          <mark key={i} className="rounded-[2px] bg-accent-soft text-accent">
            {ch}
          </mark>
        ) : (
          ch
        ),
      )}
    </>
  )
}

export function KindBadge({ kind, className }: { kind: string; className?: string }) {
  return <span className={cn('inline-block max-w-full truncate rounded border border-border-strong/80 bg-bg-muted/60 px-1.5 text-2xs leading-[16px] font-medium text-fg-muted', className)}>{kind}</span>
}

export interface ProblemsTableProps {
  rows: Problem[]
  selectedId?: string
  focused: boolean
  sort: SortSpec
  onSort: (s: SortSpec) => void
  onRowClick: (p: Problem) => void
  onRowActivate: (p: Problem) => void
  filter: string
  showNamespace: boolean
  dimmed?: boolean
}

/** Virtualised Problems table (own component: features/table is a different design). */
function cell(c: Col, r: Problem, filter: string) {
  const ref = r.summary?.ref
  const err = r.severity === Health.ERROR
  switch (c.id) {
    case 'severity':
      return <HealthDot health={err ? 'error' : 'warning'} />
    case 'kind':
      return <KindBadge kind={ref?.kind?.kind ?? ''} />
    case 'namespace':
      return <span className="truncate text-fg-muted">{ref?.namespace || '—'}</span>
    case 'name':
      return (
        <span className="mono truncate" title={ref?.namespace ? `${ref.namespace}/${ref.name}` : ref?.name}>
          <Highlight text={ref?.name ?? ''} query={filter} />
        </span>
      )
    case 'reason':
      return <span className={cn('truncate font-medium', err ? 'text-error' : 'text-warning')}>{r.reason}</span>
    case 'message':
      return (
        <span className={cn('truncate', r.message ? 'text-fg-muted' : 'text-fg-subtle')} title={r.message.length > 30 ? r.message : undefined}>
          {r.message || '—'}
        </span>
      )
    case 'since':
      return <SinceCell ms={tsToMs(r.since)} />
    case 'count':
      return r.count > 1 ? <span className="tabular-nums text-fg-subtle">×{r.count.toLocaleString()}</span> : null
  }
  return null
}


function SinceCell({ ms }: { ms: number }) {
  return (
    <span className="tabular-nums text-fg-muted" title={ms ? new Date(ms).toLocaleString() : undefined}>
      {formatAge(ms, useAgeClock())}
    </span>
  )
}

/** One Problems row, memoized: a cursor move re-renders the two rows whose selection changed. */
const ProblemRow = memo(function ProblemRow(p: {
  r: Problem
  id: string
  start: number
  template: string
  cols: Col[]
  selected: boolean
  focused: boolean
  filter: string
  onClick: (r: Problem) => void
  onActivate: (r: Problem) => void
}) {
  const { r, selected } = p
  return (
    <div
      role="row"
      aria-selected={selected}
      data-problem-id={p.id}
      className={cn(
        'absolute top-0 left-0 grid w-full cursor-default items-center gap-x-3 pr-3 pl-3 text-sm',
        selected ? (p.focused ? 'bg-row-selected-focus' : 'bg-row-selected') : 'hover:bg-row-hover',
      )}
      style={{ gridTemplateColumns: p.template, height: PROBLEM_ROW_HEIGHT, transform: `translateY(${p.start}px)` }}
      onMouseDown={(e) => {
        if (e.button === 0) p.onClick(r)
      }}
      onDoubleClick={() => p.onActivate(r)}
    >
      {selected && <span className={cn('absolute top-0 bottom-0 left-0 w-[2px]', p.focused ? 'bg-accent' : 'bg-fg-subtle/50')} />}
      {p.cols.map((c) => (
        <div key={c.id} className={cn('flex min-w-0 items-center overflow-hidden', c.align === 'right' && 'justify-end')} role="gridcell">
          {cell(c, r, p.filter)}
        </div>
      ))}
    </div>
  )
})

export const ProblemsTable = memo(function ProblemsTable(p: ProblemsTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const width = useWidth(scrollRef)
  const cols = useMemo(() => COLS.filter((c) => (!c.minWidth || width >= c.minWidth) && (c.id !== 'namespace' || p.showNamespace)), [width, p.showNamespace])
  const template = cols.map((c) => c.track).join(' ')

  const virt = useVirtualizer({
    count: p.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => PROBLEM_ROW_HEIGHT,
    overscan: 12,
  })
  // Row ids and their index, built once per row set: moving the cursor is O(1).
  const ids = useMemo(() => p.rows.map(problemId), [p.rows])
  const indexOf = useMemo(() => new Map(ids.map((id, i) => [id, i])), [ids])
  const selIndex = p.selectedId ? (indexOf.get(p.selectedId) ?? -1) : -1
  // Stable row handlers (the parent's change every render), so unchanged rows skip re-rendering.
  const handlers = useRef({ click: p.onRowClick, activate: p.onRowActivate })
  useLayoutEffect(() => {
    handlers.current = { click: p.onRowClick, activate: p.onRowActivate }
  })
  const onRowClick = useCallback((r: Problem) => handlers.current.click(r), [])
  const onRowActivate = useCallback((r: Problem) => handlers.current.activate(r), [])
  useEffect(() => {
    if (selIndex >= 0) virt.scrollToIndex(selIndex, { align: 'auto' })
  }, [selIndex, virt])

  return (
    <div ref={scrollRef} className={cn('relative h-full overflow-auto', p.dimmed && 'opacity-60 saturate-50 transition-opacity')} role="grid" aria-rowcount={p.rows.length} aria-label="Problems">
      <div
        className="sticky top-0 z-10 grid h-[26px] items-center gap-x-3 border-b border-border bg-bg-subtle/95 pr-3 pl-3 text-2xs font-medium tracking-wide text-fg-subtle uppercase backdrop-blur"
        style={{ gridTemplateColumns: template, minWidth: '100%' }}
        role="row"
      >
        {cols.map((c) => {
          const active = p.sort.id === c.id
          return (
            <button
              key={c.id}
              type="button"
              tabIndex={-1}
              className={cn('flex min-w-0 items-center gap-0.5 truncate text-left uppercase hover:text-fg', c.align === 'right' && 'justify-end', active && 'text-fg')}
              onClick={() => p.onSort({ id: c.id, desc: active ? !p.sort.desc : c.id === 'severity' || c.id === 'since' || c.id === 'count' })}
              role="columnheader"
              data-sort-id={c.id}
              title={c.id === 'severity' ? 'Severity' : undefined}
              aria-sort={active ? (p.sort.desc ? 'descending' : 'ascending') : undefined}
            >
              <span className="truncate">{c.title}</span>
              {active && c.title && (p.sort.desc ? <ArrowDown className="size-3 shrink-0" /> : <ArrowUp className="size-3 shrink-0" />)}
            </button>
          )
        })}
      </div>
      <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
        {virt.getVirtualItems().map((vi) => {
          const r = p.rows[vi.index]
          if (!r) return null
          const id = ids[vi.index]
          return (
            <ProblemRow
              key={id}
              r={r}
              id={id}
              start={vi.start}
              template={template}
              cols={cols}
              selected={id === p.selectedId}
              focused={p.focused}
              filter={p.filter}
              onClick={onRowClick}
              onActivate={onRowActivate}
            />
          )
        })}
      </div>
    </div>
  )
})
