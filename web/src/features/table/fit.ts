import { ColumnType, type Column } from '@/gen/ketui/v1/types_pb'

/**
 * Sizing of one table column.
 * - `min`: narrowest width (px) at which the column is still readable; a column
 *   is never rendered narrower than this — it is hidden instead.
 * - `grow`: share of the spare width this column takes, up to `max`.
 * - `flex`: the one column that absorbs whatever width is left (never hidden).
 * - `priority`: 0 = keep as long as possible; higher numbers are hidden first
 *   when the minimum widths don't fit (same meaning as `Column.priority`).
 */
export interface ColSpec {
  id: string
  min: number
  max?: number
  grow: number
  priority: number
  flex?: boolean
}

export interface FitOptions {
  /** Horizontal gap between columns (px). */
  gap: number
  /** Total horizontal padding of a row (px). */
  padding: number
}

export interface FittedColumn {
  id: string
  width: number
}

/** Share of spare width the flexible column takes relative to `grow` of the others. */
const FLEX_GROW = 4

/**
 * Fits columns into `width`: hides columns by priority (highest number first,
 * rightmost first on ties; the flexible column never) until their minimum
 * widths fit, then shares the spare width out (capped by `max`), the rest going
 * to the flexible column. Returns the visible columns, in order, with integer
 * pixel widths whose sum never exceeds the available width (except when the
 * flexible column alone is wider than the pane).
 */
export function fitColumns(specs: ColSpec[], width: number, opts: FitOptions): FittedColumn[] {
  const cols = [...specs]
  const avail = () => Math.floor(width) - opts.padding - opts.gap * Math.max(0, cols.length - 1)
  const sumMin = () => cols.reduce((a, c) => a + c.min, 0)

  while (sumMin() > avail()) {
    let victim = -1
    for (let i = 0; i < cols.length; i++) {
      if (cols[i].flex) continue
      if (victim < 0 || cols[i].priority >= cols[victim].priority) victim = i
    }
    if (victim < 0) break
    cols.splice(victim, 1)
  }

  const space = avail()
  const widths = cols.map((c) => c.min)
  let spare = space - sumMin()
  // Water-fill the spare width by weight, respecting `max`.
  const open = new Set(cols.map((_, i) => i).filter((i) => (cols[i].flex ? FLEX_GROW : cols[i].grow) > 0))
  while (spare > 0.5 && open.size > 0) {
    const weight = [...open].reduce((a, i) => a + (cols[i].flex ? FLEX_GROW : cols[i].grow), 0)
    let used = 0
    for (const i of [...open]) {
      const c = cols[i]
      const share = (spare * (c.flex ? FLEX_GROW : c.grow)) / weight
      const room = c.flex || c.max === undefined ? Infinity : c.max - widths[i]
      const add = Math.min(share, room)
      widths[i] += add
      used += add
      if (add >= room) open.delete(i)
    }
    spare -= used
    if (used < 0.5) break
  }

  const out = cols.map((c, i) => ({ id: c.id, width: Math.floor(widths[i]) }))
  const flexIdx = cols.findIndex((c) => c.flex)
  if (flexIdx >= 0) {
    // Rounding leftovers (and anything no other column could take) go to the flexible column.
    const others = out.reduce((a, c, i) => (i === flexIdx ? a : a + c.width), 0)
    out[flexIdx].width = Math.max(40, space - others)
  }
  return out
}

/** How a column takes its share of the width. */
export type ColSize = Omit<ColSpec, 'id'>

/** Rough header width: 10.5px uppercase tracking-wide Inter, plus room for the sort arrow. */
export function headerWidth(title: string): number {
  return Math.ceil(title.length * 6.8) + 14
}

/** Status values that must fit without truncation: CrashLoopBackOff, ContainerCreating, ImagePullBackOff. */
export const STATUS_MIN = 120

/** Width of a metrics cell: sparkline + value + percentage. */
export const METRIC_WIDTH = 128

/**
 * Sizing for one of a kind's declared columns. In Event tables Message is the
 * flexible column and Type goes before Reason/Object on narrow panes (Reason
 * carries the warning colour on its own).
 */
export function sizeOf(c: Column, kind?: string): ColSize {
  const isEvent = isEventTable(kind)
  const h = headerWidth(c.title)
  const base = (min: number, max: number | undefined, grow: number) => ({
    min: Math.max(min, h),
    max: max === undefined ? undefined : Math.max(max, min, h),
    grow,
    priority: isEvent && c.key === 'type' ? Math.max(c.priority, 0.5) : c.priority,
    flex: isEvent && c.key === 'message',
  })
  switch (c.key) {
    case 'status':
    case 'phase':
      return base(STATUS_MIN, 150, 0.1)
    case 'message':
      return base(220, undefined, 1)
    case 'reason':
      return base(110, 180, 0.4)
    case 'node':
    case 'object':
    case 'involved':
    case 'claim':
    case 'volume':
    case 'target':
      return base(110, 260, 1)
    case 'metrics': // several per row, values only
      return base(96, 260, 1)
    case 'image':
    case 'images':
      return base(140, 340, 1)
    case 'ip':
    case 'cluster_ip':
    case 'internal_ip':
      return base(96, 120, 0.3)
    case 'ready':
      return base(44, 64, 0.1)
  }
  switch (c.type) {
    case ColumnType.AGE:
      return base(52, 64, 0)
    case ColumnType.NUMBER:
      return base(44, 80, 0.1)
    case ColumnType.QUANTITY:
      return base(64, 96, 0.2)
    default:
      return base(72, 200, 0.5)
  }
}

/** An event has no name worth showing: its message is what the table is about. */
export const isEventTable = (kind?: string) => kind === 'Event'

/** Keys of declared columns that already say what a generic Status column would. */
const STATUS_LIKE = new Set(['status', 'phase', 'state', 'reason'])

/** Whether a table of this kind gets the generic Status column. */
export function wantsGenericStatus(kind: string | undefined, columns: Column[]): boolean {
  if (isEventTable(kind)) return false
  return !columns.some((c) => STATUS_LIKE.has(c.key))
}
