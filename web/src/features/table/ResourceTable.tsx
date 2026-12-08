import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { ColumnType, type Column, type Summary } from '@/gen/ketui/v1/types_pb'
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

export const ROW_HEIGHT = 26

interface ColMeta {
  track: string
  align?: 'right'
  sortId?: string
  title: string
}

export interface ResourceTableProps {
  rows: Summary[]
  columns: Column[]
  /** Rows may mix kinds (owner / owned relations): show a Kind column. */
  mixedKinds: boolean
  showNamespace: boolean
  /** Namespace Scope used to dim out-of-scope rows (empty = all in scope). */
  scope: string[]
  selectedUid?: string
  focused: boolean
  sort: SortSpec
  onSort: (s: SortSpec) => void
  onRowClick: (s: Summary, index: number) => void
  onRowActivate: (s: Summary, index: number) => void
  changed: Map<string, number>
  metrics?: { view: MetricsView; nodes: boolean }
  filter: string
  dimmed?: boolean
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

function trackFor(c: Column): string {
  switch (c.key) {
    case 'message':
      return 'minmax(200px, 3fr)'
    case 'node':
    case 'object':
    case 'involved':
      return 'minmax(110px, 1.2fr)'
    case 'image':
    case 'images':
      return 'minmax(140px, 1.4fr)'
  }
  switch (c.type) {
    case ColumnType.AGE:
      return '64px'
    case ColumnType.NUMBER:
      return 'minmax(64px, 0.5fr)'
    case ColumnType.QUANTITY:
      return 'minmax(72px, 0.5fr)'
    default:
      return 'minmax(72px, 0.8fr)'
  }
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
  const maxPriority = width < 520 ? 0 : width < 780 ? 1 : width < 1100 ? 2 : 99
  const scopeSet = useMemo(() => new Set(p.scope), [p.scope])
  const showMetrics = !!p.metrics && p.metrics.view.status === 'available'

  const defs = useMemo(() => {
    const cols: ColumnDef<Summary>[] = []
    const meta = (m: ColMeta) => m
    cols.push({
      id: 'name',
      meta: meta({ track: 'minmax(180px, 2.4fr)', sortId: 'name', title: 'Name' }),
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
    })
    if (p.mixedKinds) {
      cols.push({
        id: 'kind',
        meta: meta({ track: 'minmax(84px, 0.7fr)', sortId: 'kind', title: 'Kind' }),
        cell: ({ row }) => <span className="truncate text-fg-muted">{row.original.ref?.kind?.kind}</span>,
      })
    }
    if (p.showNamespace) {
      cols.push({
        id: 'namespace',
        meta: meta({ track: 'minmax(90px, 0.9fr)', sortId: 'namespace', title: 'Namespace' }),
        cell: ({ row }) => <span className="truncate text-fg-muted">{row.original.ref?.namespace}</span>,
      })
    }
    const visible = p.columns.filter((c) => c.priority <= maxPriority)
    const hasStatus = visible.some((c) => c.key === 'status')
    if (!hasStatus) {
      cols.push({
        id: 'status',
        meta: meta({ track: 'minmax(90px, 1fr)', sortId: 'status', title: 'Status' }),
        cell: ({ row }) => {
          const s = row.original
          return <span className={cn('truncate', s.deleting ? 'text-fg-subtle' : healthTextClass(healthName(s.health)))}>{s.deleting ? 'Terminating' : s.status}</span>
        },
      })
    }
    for (const c of visible) {
      if (c.key === 'name' || c.key === 'namespace') continue
      const right = c.type === ColumnType.NUMBER || c.type === ColumnType.QUANTITY || c.type === ColumnType.AGE
      cols.push({
        id: `f:${c.key}`,
        meta: meta({ track: trackFor(c), align: right ? 'right' : undefined, sortId: `f:${c.key}`, title: c.title }),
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
          if (c.key === 'type' && v === 'Warning') return <span className="text-warning">{v}</span>
          return (
            <span className={cn('truncate', right && 'tabular-nums', c.key === 'message' && 'text-fg-muted')} title={v.length > 40 ? v : undefined}>
              {v}
            </span>
          )
        },
      })
    }
    if (!p.columns.some((c) => c.type === ColumnType.AGE)) {
      cols.push({
        id: 'created',
        meta: meta({ track: '64px', align: 'right', sortId: 'created', title: 'Age' }),
        cell: ({ row }) => <span className="tabular-nums text-fg-muted">{formatAge(tsToMs(row.original.created), now)}</span>,
      })
    }
    if (showMetrics && p.metrics) {
      const { view, nodes } = p.metrics
      cols.push({
        id: 'cpu',
        meta: meta({ track: '140px', align: 'right', sortId: 'cpu', title: 'CPU' }),
        cell: ({ row }) => <MetricCell s={row.original} view={view} which="cpu" nodes={nodes} />,
      })
      cols.push({
        id: 'mem',
        meta: meta({ track: '140px', align: 'right', sortId: 'mem', title: 'Memory' }),
        cell: ({ row }) => <MetricCell s={row.original} view={view} which="mem" nodes={nodes} />,
      })
    }
    return cols
    // `now` and metrics version are intentionally part of the deps to refresh cells.
  }, [p.columns, p.mixedKinds, p.showNamespace, p.filter, p.metrics, showMetrics, maxPriority, scopeSet, now])

  const table = useReactTable({
    data: p.rows,
    columns: defs,
    getCoreRowModel: getCoreRowModel(),
    getRowId: uidOf,
  })
  const rowModel = table.getRowModel()
  const template = defs.map((d) => (d.meta as ColMeta).track).join(' ')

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
          const changedAt = p.changed.get(id)
          const flash = changedAt !== undefined && now - changedAt < 1600 && Date.now() - changedAt < 1600
          const ns = s.ref?.namespace ?? ''
          const outOfScope = !!ns && scopeSet.size > 0 && !scopeSet.has(ns)
          return (
            <div
              key={id}
              role="row"
              aria-selected={selected}
              data-row-uid={id}
              className={cn(
                'absolute top-0 left-0 grid w-full cursor-default items-center gap-x-3 pr-3 pl-3 text-sm',
                selected ? (p.focused ? 'bg-row-selected-focus' : 'bg-row-selected') : 'hover:bg-row-hover',
                outOfScope && 'opacity-55',
              )}
              style={{ gridTemplateColumns: template, height: ROW_HEIGHT, transform: `translateY(${vi.start}px)` }}
              onMouseDown={(e) => {
                if (e.button === 0) p.onRowClick(s, vi.index)
              }}
              onDoubleClick={() => p.onRowActivate(s, vi.index)}
            >
              {selected && <span className={cn('absolute top-0 bottom-0 left-0 w-[2px]', p.focused ? 'bg-accent' : 'bg-fg-subtle/50')} />}
              {flash && <span key={changedAt} className="pointer-events-none absolute inset-0 animate-row-flash" />}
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
