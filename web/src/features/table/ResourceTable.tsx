import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUp, Check, Minus } from 'lucide-react'
import { ColumnType, type Column, type Summary } from '@/gen/ketui/v1/types_pb'
import { fitColumns, METRIC_WIDTH, specForColumn, STATUS_MIN, wantsGenericStatus, type ColSpec } from './fit'
import { HealthDot } from '@/components/HealthDot'
import { healthTextClass } from '@/lib/health'
import { fuzzyIndices } from '@/lib/fuzzy'
import { formatBytes, formatCpu, healthName } from '@/lib/k8s'
import { formatAge, parseTime, tsToMs } from '@/lib/time'
import { cn } from '@/lib/utils'
import { metricsKey, type MetricsView } from '@/store/metrics'
import type { SortSpec } from '@/store/tabs'
import { isLabelFilter } from './rows'
import { Sparkline } from './Sparkline'
import { columnKeyOf } from './columns'

export const ROW_HEIGHT = 26

interface ColMeta {
  align?: 'right'
  sortId?: string
  title: string
}

interface TableCol {
  def: ColumnDef<Summary>
  spec: ColSpec
}

/** Row horizontal padding (pl-3 + pr-3) and column gap (gap-x-3), in px. */
const FIT = { padding: 24, gap: 12 }

export interface ResourceTableProps {
  rows: Summary[]
  columns: Column[]
  /** Kind of every row (undefined when rows mix kinds). Events get their own column set. */
  kind?: string
  /** Rows may mix kinds (owner / owned relations): show a Kind column. */
  mixedKinds: boolean
  showNamespace: boolean
  /** Namespace Scope used to dim out-of-scope rows (empty = all in scope). */
  scope: string[]
  selectedUid?: string
  focused: boolean
  sort: SortSpec
  onSort: (s: SortSpec) => void
  onRowClick: (s: Summary, index: number, mods: RowClickMods) => void
  onRowActivate: (s: Summary, index: number) => void
  changed: Map<string, number>
  metrics?: { view: MetricsView; nodes: boolean }
  filter: string
  dimmed?: boolean
  /** Row ids in the Pane's Selection (marked for bulk actions). Non-empty shows the marker column. */
  marked?: ReadonlySet<string>
  /** Layout column keys to show, in order (`LayoutPane.columns`); empty = the kind's defaults. Name always shows. */
  visible?: string[]
}

/** Modifier keys of a row click: Ctrl/⌘ toggles the row in the Selection, Shift extends a range. */
export interface RowClickMods {
  toggle: boolean
  range: boolean
}

/** Width of the Selection marker column (px). */
const MARK_COL = 14
const NO_MARKS: ReadonlySet<string> = new Set()

function Marker({ on, partial }: { on: boolean; partial?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-3 items-center justify-center rounded-[3px] border transition-colors',
        on || partial ? 'border-accent bg-accent text-accent-fg' : 'border-border-strong bg-bg',
      )}
    >
      {on ? <Check className="size-2.5" strokeWidth={3.5} /> : partial ? <Minus className="size-2.5" strokeWidth={3.5} /> : null}
    </span>
  )
}

function uidOf(s: Summary) {
  return s.ref?.uid || `${s.ref?.namespace}/${s.ref?.name}`
}

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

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
  const idx = useMemo(() => (query && !isLabelFilter(query) ? new Set(fuzzyIndices(query, text)) : null), [query, text])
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

function pct(v: number, of: number) {
  if (!of) return ''
  return `${Math.round((v / of) * 100)}%`
}

function MetricCell({ s, view, which, nodes }: { s: Summary; view: MetricsView; which: 'cpu' | 'mem'; nodes: boolean }) {
  const ser = view.series.get(metricsKey(nodes ? '' : (s.ref?.namespace ?? ''), s.ref?.name ?? ''))
  if (!ser || !ser.t.length) return <span className="text-fg-subtle">–</span>
  const values = which === 'cpu' ? ser.cpu : ser.mem
  const last = values[values.length - 1]
  let req = 0
  let lim = 0
  if (s.detail.case === 'pod') {
    req = Number(which === 'cpu' ? (s.detail.value.requests?.cpuMillis ?? 0n) : (s.detail.value.requests?.memoryBytes ?? 0n))
    lim = Number(which === 'cpu' ? (s.detail.value.limits?.cpuMillis ?? 0n) : (s.detail.value.limits?.memoryBytes ?? 0n))
  } else if (s.detail.case === 'node') {
    req = Number(which === 'cpu' ? (s.detail.value.allocatable?.cpuMillis ?? 0n) : (s.detail.value.allocatable?.memoryBytes ?? 0n))
  }
  const p = req ? last / req : 0
  const pl = lim ? last / lim : 0
  const tone = pl > 0.9 || (nodes && p > 0.9) ? 'text-error' : pl > 0.75 || p > 1 ? 'text-warning' : 'text-fg-subtle'
  const title = [
    `${which === 'cpu' ? 'CPU' : 'Memory'}: ${which === 'cpu' ? formatCpu(last) : formatBytes(last)}`,
    req ? `${pct(last, req)} of ${nodes ? 'allocatable' : 'request'}` : '',
    lim ? `${pct(last, lim)} of limit` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <span className="flex min-w-0 items-center justify-end gap-1.5" title={title}>
      <Sparkline values={values} className={cn(tone === 'text-fg-subtle' ? 'text-accent/70' : tone)} />
      <span className="w-[42px] text-right tabular-nums">{which === 'cpu' ? formatCpu(last) : formatBytes(last)}</span>
      <span className={cn('w-[30px] text-right text-2xs tabular-nums', tone)}>{req ? pct(last, req) : ''}</span>
    </span>
  )
}

export const ResourceTable = memo(function ResourceTable(p: ResourceTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const width = useWidth(scrollRef)
  const now = useNow(5000)
  const scopeSet = useMemo(() => new Set(p.scope), [p.scope])
  const showMetrics = !!p.metrics && p.metrics.view.status === 'available'
  const isEvent = p.kind === 'Event'

  const all = useMemo(() => {
    const cols: TableCol[] = []
    const add = (spec: Omit<ColSpec, 'id'>, def: ColumnDef<Summary> & { id: string; meta: ColMeta }) => cols.push({ spec: { ...spec, id: def.id }, def })
    if (!isEvent) {
      add(
        { min: 224, grow: 0, priority: 0, flex: true },
        {
          id: 'name',
          meta: { sortId: 'name', title: 'Name' },
          cell: ({ row }) => {
            const s = row.original
            const ns = s.ref?.namespace ?? ''
            const outOfScope = !!ns && scopeSet.size > 0 && !scopeSet.has(ns)
            return (
              <span className="flex min-w-0 items-center gap-2">
                <HealthDot health={healthName(s.health)} pulse />
                <span className={cn('mono truncate', s.deleting && 'text-fg-subtle line-through decoration-fg-subtle/50')}>
                  <Highlight text={s.ref?.name ?? ''} query={p.filter} />
                </span>
                {outOfScope && <span className="shrink-0 rounded border border-border-strong px-1 text-2xs text-fg-muted">{ns}</span>}
              </span>
            )
          },
        },
      )
    }
    const want = new Set(p.visible ?? [])
    if (p.mixedKinds || want.has('kind')) {
      add(
        { min: 80, max: 140, grow: 0.3, priority: 0.25 },
        { id: 'kind', meta: { sortId: 'kind', title: 'Kind' }, cell: ({ row }) => <span className="truncate text-fg-muted">{row.original.ref?.kind?.kind}</span> },
      )
    }
    if (p.showNamespace || want.has('namespace')) {
      add(
        { min: 90, max: 160, grow: 0.4, priority: 0.25 },
        { id: 'namespace', meta: { sortId: 'namespace', title: 'Namespace' }, cell: ({ row }) => <span className="truncate text-fg-muted">{row.original.ref?.namespace}</span> },
      )
    }
    if (wantsGenericStatus(p.kind ?? '', p.columns)) {
      add(
        { min: STATUS_MIN, max: 150, grow: 0.1, priority: 0 },
        {
          id: 'status',
          meta: { sortId: 'status', title: 'Status' },
          cell: ({ row }) => {
            const s = row.original
            return <span className={cn('truncate', s.deleting ? 'text-fg-subtle' : healthTextClass(healthName(s.health)))}>{s.deleting ? 'Terminating' : s.status}</span>
          },
        },
      )
    }
    for (const c of p.columns) {
      if (c.key === 'name' || c.key === 'namespace') continue
      const right = c.type === ColumnType.NUMBER || c.type === ColumnType.QUANTITY || c.type === ColumnType.AGE
      add(specForColumn(c, p.kind), {
        id: `f:${c.key}`,
        meta: { align: right ? 'right' : undefined, sortId: `f:${c.key}`, title: c.title },
        cell: ({ row }) => {
          const s = row.original
          const v = s.fields[c.key] ?? ''
          if (c.key === 'status') {
            return <span className={cn('truncate', s.deleting ? 'text-fg-subtle' : healthTextClass(healthName(s.health)))}>{s.deleting ? 'Terminating' : v || s.status}</span>
          }
          if (c.type === ColumnType.AGE) return <span className="tabular-nums text-fg-muted">{formatAge(parseTime(v), now)}</span>
          if (c.key === 'restarts' && Number(v) > 0) {
            return <span className={cn('tabular-nums', Number(v) > 5 ? 'text-warning' : '')}>{v}</span>
          }
          if (isEvent) {
            const warn = s.fields.type === 'Warning'
            if (c.key === 'type') return <span className={cn('truncate', warn ? 'font-medium text-warning' : 'text-fg-muted')}>{v}</span>
            if (c.key === 'reason') {
              return (
                <span className={cn('flex min-w-0 items-center gap-1.5', warn && 'text-warning')}>
                  {warn && <HealthDot health="warning" />}
                  <span className="truncate">{v}</span>
                </span>
              )
            }
            if (c.key === 'object') return <span className="mono truncate text-fg-muted">{v}</span>
            if (c.key === 'message') return <span className={cn('truncate', warn ? 'text-fg' : 'text-fg-muted')} title={v.length > 40 ? v : undefined}>{v}</span>
          } else if (c.key === 'type' && v === 'Warning') return <span className="text-warning">{v}</span>
          return (
            <span className={cn('truncate', right && 'tabular-nums', c.key === 'message' && 'text-fg-muted')} title={v.length > 40 ? v : undefined}>
              {v}
            </span>
          )
        },
      })
    }
    if (!p.columns.some((c) => c.type === ColumnType.AGE)) {
      add(
        { min: 52, max: 64, grow: 0, priority: 0 },
        {
          id: 'created',
          meta: { align: 'right', sortId: 'created', title: 'Age' },
          cell: ({ row }) => <span className="tabular-nums text-fg-muted">{formatAge(tsToMs(row.original.created), now)}</span>,
        },
      )
    }
    if (showMetrics && p.metrics) {
      const { view, nodes } = p.metrics
      // A sparkline column is one unit: shown whole or hidden, after the kind's optional columns.
      add(
        { min: METRIC_WIDTH, max: METRIC_WIDTH, grow: 0, priority: 0.5 },
        { id: 'cpu', meta: { align: 'right', sortId: 'cpu', title: 'CPU' }, cell: ({ row }) => <MetricCell s={row.original} view={view} which="cpu" nodes={nodes} /> },
      )
      add(
        { min: METRIC_WIDTH, max: METRIC_WIDTH, grow: 0, priority: 0.5 },
        { id: 'mem', meta: { align: 'right', sortId: 'mem', title: 'Memory' }, cell: ({ row }) => <MetricCell s={row.original} view={view} which="mem" nodes={nodes} /> },
      )
    }
    if (!p.visible?.length) return cols
    const order = new Map(p.visible.map((k, i) => [k, i]))
    const rank = (c: TableCol) => (c.spec.id === 'name' ? (order.get('name') ?? -1) : (order.get(columnKeyOf(c.spec.id)) ?? 1e9))
    return cols.filter((c) => c.spec.id === 'name' || order.has(columnKeyOf(c.spec.id))).sort((a, b) => rank(a) - rank(b))
    // `now` and metrics version are intentionally part of the deps to refresh cells.
  }, [p.columns, p.kind, isEvent, p.mixedKinds, p.showNamespace, p.filter, p.metrics, showMetrics, scopeSet, now, p.visible])

  const marked = p.marked ?? NO_MARKS
  const marking = marked.size > 0
  const fitWidth = marking ? width - MARK_COL - FIT.gap : width
  const fitted = useMemo(() => fitColumns(all.map((c) => c.spec), fitWidth, FIT), [all, fitWidth])
  const visibleKey = fitted.map((f) => f.id).join('|')
  const defs = useMemo(() => {
    const ids = new Set(visibleKey.split('|'))
    return all.filter((c) => ids.has(c.spec.id)).map((c) => c.def)
  }, [all, visibleKey])
  const template = (marking ? `${MARK_COL}px ` : '') + fitted.map((f) => `${f.width}px`).join(' ')
  const allMarked = marking && p.rows.every((r) => marked.has(uidOf(r)))

  const table = useReactTable({
    data: p.rows,
    columns: defs,
    getCoreRowModel: getCoreRowModel(),
    getRowId: uidOf,
  })
  const rowModel = table.getRowModel()

  const virt = useVirtualizer({
    count: p.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  })

  const selIndex = useMemo(() => (p.selectedUid ? p.rows.findIndex((r) => uidOf(r) === p.selectedUid) : -1), [p.rows, p.selectedUid])
  useEffect(() => {
    if (selIndex >= 0) virt.scrollToIndex(selIndex, { align: 'auto' })
  }, [selIndex, virt])

  const headerGroup = table.getHeaderGroups()[0]

  return (
    <div ref={scrollRef} className={cn('relative h-full overflow-auto', p.dimmed && 'opacity-60 saturate-50 transition-opacity')} role="grid" aria-rowcount={p.rows.length}>
      <div
        className="sticky top-0 z-10 grid h-[26px] items-center gap-x-3 border-b border-border bg-bg-subtle/95 pr-3 pl-3 text-2xs font-medium tracking-wide text-fg-subtle uppercase backdrop-blur"
        style={{ gridTemplateColumns: template, minWidth: '100%' }}
        role="row"
      >
        {marking && (
          <span className="flex items-center" title={`${marked.size} selected`}>
            <Marker on={allMarked} partial={!allMarked} />
          </span>
        )}
        {headerGroup.headers.map((h) => {
          const m = h.column.columnDef.meta as ColMeta
          const active = p.sort.id === m.sortId
          return (
            <button
              key={h.id}
              type="button"
              tabIndex={-1}
              className={cn('flex min-w-0 items-center gap-0.5 truncate text-left uppercase hover:text-fg', m.align === 'right' && 'justify-end', active && 'text-fg')}
              onClick={() => m.sortId && p.onSort({ id: m.sortId, desc: active ? !p.sort.desc : false })}
              role="columnheader"
              data-sort-id={m.sortId}
              aria-sort={active ? (p.sort.desc ? 'descending' : 'ascending') : undefined}
            >
              <span className="truncate">{m.title}</span>
              {active && (p.sort.desc ? <ArrowDown className="size-3 shrink-0" /> : <ArrowUp className="size-3 shrink-0" />)}
            </button>
          )
        })}
      </div>
      <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
        {virt.getVirtualItems().map((vi) => {
          const row = rowModel.rows[vi.index]
          if (!row) return null
          const s = row.original
          const id = row.id
          const selected = id === p.selectedUid
          const isMarked = marking && marked.has(id)
          const changedAt = p.changed.get(id)
          const flash = changedAt !== undefined && now - changedAt < 1600 && Date.now() - changedAt < 1600
          const ns = s.ref?.namespace ?? ''
          const outOfScope = !!ns && scopeSet.size > 0 && !scopeSet.has(ns)
          return (
            <div
              key={id}
              role="row"
              aria-selected={selected}
              aria-checked={marking ? isMarked : undefined}
              data-row-uid={id}
              data-marked={isMarked || undefined}
              className={cn(
                'absolute top-0 left-0 grid w-full cursor-default items-center gap-x-3 pr-3 pl-3 text-sm',
                selected ? (p.focused ? 'bg-row-selected-focus' : 'bg-row-selected') : isMarked ? 'bg-accent-soft' : 'hover:bg-row-hover',
                selected && isMarked && 'shadow-[inset_0_0_0_100vmax_var(--accent-soft)]',
                outOfScope && 'opacity-55',
              )}
              style={{ gridTemplateColumns: template, height: ROW_HEIGHT, transform: `translateY(${vi.start}px)` }}
              onMouseDown={(e) => {
                if (e.button !== 0) return
                // Shift-click would otherwise select text.
                if (e.shiftKey) e.preventDefault()
                p.onRowClick(s, vi.index, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })
              }}
              onDoubleClick={() => p.onRowActivate(s, vi.index)}
            >
              {selected && <span className={cn('absolute top-0 bottom-0 left-0 w-[2px]', p.focused ? 'bg-accent' : 'bg-fg-subtle/50')} />}
              {flash && <span key={changedAt} className="pointer-events-none absolute inset-0 animate-row-flash" />}
              {marking && (
                <span className="relative flex items-center">
                  <Marker on={isMarked} />
                </span>
              )}
              {row.getVisibleCells().map((cell) => {
                const m = cell.column.columnDef.meta as ColMeta
                return (
                  <div key={cell.id} className={cn('relative flex min-w-0 items-center overflow-hidden', m.align === 'right' && 'justify-end')} role="gridcell">
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
    </div>
  )
})
