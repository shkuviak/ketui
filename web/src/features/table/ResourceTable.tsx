import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef, type Row } from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUp, Check, Minus } from 'lucide-react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { useNow, useWidth } from '@/lib/hooks'
import { cn } from '@/lib/utils'
import type { SortSpec } from '@/store/tabs'
import { Cell } from './cells'
import type { TableColumn } from './columns'
import { parseFilter } from './filter'
import { fitColumns, type ColSpec } from './fit'
import { MetricsCtx, type TableMetrics } from './metricsContext'
import { isLabelFilter } from './rows'
import { rowId } from './selection'

export const ROW_HEIGHT = 26

interface ColMeta {
  align?: 'right'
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
  /** What to show (`viewColumns`); the least important ones are dropped when they don't fit. */
  columns: TableColumn[]
  /** Kind of every row (undefined when rows mix kinds). */
  kind?: string
  /** Namespace Scope used to dim out-of-scope rows (empty = all in scope). */
  scope: string[]
  selectedKey?: string
  focused: boolean
  sort: SortSpec
  onSort: (s: SortSpec) => void
  onRowClick: (s: Summary, index: number, mods: RowClickMods) => void
  onRowActivate: (s: Summary, index: number) => void
  /** When a row (by `rowId`) last changed live, for the highlight. */
  changedAt: (id: string) => number | undefined
  metrics?: TableMetrics
  filter: string
  dimmed?: boolean
  /** Row ids in the Pane's Selection (marked for bulk actions). Non-empty shows the marker column. */
  marked?: ReadonlySet<string>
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


/**
 * One table row, memoized: moving the cursor re-renders the two rows whose selection changed, not
 * every visible row. Its cells depend only on `row`, which react-table rebuilds whenever the data or
 * the column definitions change (filter highlight, metrics, age tick).
 */
const TableRow = memo(function TableRow(p: {
  row: Row<Summary>
  index: number
  start: number
  template: string
  selected: boolean
  focused: boolean
  marking: boolean
  isMarked: boolean
  /** The live change being highlighted, if any. */
  flashAt: number | undefined
  outOfScope: boolean
  onClick: (s: Summary, index: number, mods: RowClickMods) => void
  onActivate: (s: Summary, index: number) => void
}) {
  const s = p.row.original
  const { selected, isMarked } = p
  return (
    <div
      role="row"
      aria-selected={selected}
      aria-checked={p.marking ? isMarked : undefined}
      data-row-uid={p.row.id}
      data-marked={isMarked || undefined}
      className={cn(
        'absolute top-0 left-0 grid w-full cursor-default items-center gap-x-3 pr-3 pl-3 text-sm',
        selected ? (p.focused ? 'bg-row-selected-focus' : 'bg-row-selected') : isMarked ? 'bg-accent-soft' : 'hover:bg-row-hover',
        selected && isMarked && 'shadow-[inset_0_0_0_100vmax_var(--accent-soft)]',
        p.outOfScope && 'opacity-55',
      )}
      style={{ gridTemplateColumns: p.template, height: ROW_HEIGHT, transform: `translateY(${p.start}px)` }}
      onMouseDown={(e) => {
        if (e.button !== 0) return
        // Shift-click would otherwise select text.
        if (e.shiftKey) e.preventDefault()
        p.onClick(s, p.index, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })
      }}
      onDoubleClick={() => p.onActivate(s, p.index)}
    >
      {selected && <span className={cn('absolute top-0 bottom-0 left-0 w-[2px]', p.focused ? 'bg-accent' : 'bg-fg-subtle/50')} />}
      {p.flashAt !== undefined && <span key={p.flashAt} className="pointer-events-none absolute inset-0 animate-row-flash" />}
      {p.marking && (
        <span className="relative flex items-center">
          <Marker on={isMarked} />
        </span>
      )}
      {p.row.getVisibleCells().map((cell) => {
        const m = cell.column.columnDef.meta as ColMeta
        return (
          <div key={cell.id} className={cn('relative flex min-w-0 items-center overflow-hidden', m.align === 'right' && 'justify-end')} role="gridcell">
            {flexRender(cell.column.columnDef.cell, cell.getContext())}
          </div>
        )
      })}
    </div>
  )
})

export const ResourceTable = memo(function ResourceTable(p: ResourceTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const width = useWidth(scrollRef)
  const now = useNow(5000)
  const scopeSet = useMemo(() => new Set(p.scope), [p.scope])

  // Only the free text of the filter highlights names (not `column:value` terms).
  const nameQuery = useMemo(() => parseFilter(p.filter).text, [p.filter])
  const all = useMemo(() => {
    const look = { kind: p.kind, query: isLabelFilter(nameQuery) ? '' : nameQuery, outOfScope: (ns: string) => scopeSet.size > 0 && !scopeSet.has(ns) }
    return p.columns.map((c): TableCol => ({
      spec: { ...c.size, id: c.key },
      def: { id: c.key, meta: { align: c.align, title: c.title } satisfies ColMeta, cell: ({ row }) => <Cell column={c} s={row.original} {...look} /> },
    }))
    // Age and metric cells refresh themselves (AgeCell, MetricsCtx): neither the clock nor the
    // metrics version may be a dependency here.
  }, [p.columns, p.kind, nameQuery, scopeSet])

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
  const allMarked = marking && p.rows.every((r) => marked.has(rowId(r)))

  const table = useReactTable({
    data: p.rows,
    columns: defs,
    getCoreRowModel: getCoreRowModel(),
    getRowId: rowId,
  })
  const rowModel = table.getRowModel()

  const virt = useVirtualizer({
    count: p.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  })

  // Row index by id, built once per row set: moving the cursor is then O(1).
  const indexOf = useMemo(() => new Map(p.rows.map((r, i) => [rowId(r), i])), [p.rows])
  const selIndex = p.selectedKey ? (indexOf.get(p.selectedKey) ?? -1) : -1
  useEffect(() => {
    if (selIndex >= 0) virt.scrollToIndex(selIndex, { align: 'auto' })
  }, [selIndex, virt])

  // Stable row handlers (the parent's change every render), so unchanged rows skip re-rendering.
  const handlers = useRef({ click: p.onRowClick, activate: p.onRowActivate })
  useLayoutEffect(() => {
    handlers.current = { click: p.onRowClick, activate: p.onRowActivate }
  })
  const onRowClick = useCallback((s: Summary, i: number, mods: RowClickMods) => handlers.current.click(s, i, mods), [])
  const onRowActivate = useCallback((s: Summary, i: number) => handlers.current.activate(s, i), [])

  const headerGroup = table.getHeaderGroups()[0]

  return (
    <MetricsCtx.Provider value={p.metrics}>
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
          const active = p.sort.id === h.column.id
          return (
            <button
              key={h.id}
              type="button"
              tabIndex={-1}
              className={cn('flex min-w-0 items-center gap-0.5 truncate text-left uppercase hover:text-fg', m.align === 'right' && 'justify-end', active && 'text-fg')}
              onClick={() => p.onSort({ id: h.column.id, desc: active ? !p.sort.desc : false })}
              role="columnheader"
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
          const id = row.id
          const changedAt = p.changedAt(id)
          const ns = row.original.ref?.namespace ?? ''
          return (
            <TableRow
              key={id}
              row={row}
              index={vi.index}
              start={vi.start}
              template={template}
              selected={id === p.selectedKey}
              focused={p.focused}
              marking={marking}
              isMarked={marking && marked.has(id)}
              flashAt={changedAt !== undefined && now - changedAt < 1600 && Date.now() - changedAt < 1600 ? changedAt : undefined}
              outOfScope={!!ns && scopeSet.size > 0 && !scopeSet.has(ns)}
              onClick={onRowClick}
              onActivate={onRowActivate}
            />
          )
        })}
      </div>
    </div>
    </MetricsCtx.Provider>
  )
})
