import { createContext, useContext, type ReactNode } from 'react'
import { ColumnType, type Summary } from '@/gen/ketui/v1/types_pb'
import { HealthDot } from '@/components/HealthDot'
import { Highlight } from '@/components/Highlight'
import { contextTone } from '@/features/contexts/accent'
import { useAgeClock } from '@/lib/clock'
import { healthTextClass } from '@/lib/health'
import { formatBytes, formatCpu, healthName } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { useCluster } from '@/store/cluster'
import type { MetricsView } from '@/store/metrics'
import { metricValues, type TableColumn } from './columns'
import { isEventTable } from './fit'
import { Sparkline } from './Sparkline'

/** A row's Context, in its colour. */
function ContextCell({ context }: { context: string }) {
  const tone = contextTone(
    useCluster((s) => s.contexts.find((c) => c.name === context)),
    'text-fg-muted',
  )
  return (
    <span {...tone} className={cn('mono truncate', tone.className)}>
      {context}
    </span>
  )
}

// ---------- live cell inputs ----------
// Cells that change with time or metrics read them here, not through the column definitions: a
// new definition rebuilds react-table's row model and re-renders every row, while these refresh
// only the cells on screen.

export interface TableMetrics {
  view: MetricsView
  nodes: boolean
}

/** The table's metrics, for its metric cells. */
export const MetricsCtx = createContext<TableMetrics | undefined>(undefined)

function MetricCellLive(p: { s: Summary; which: 'cpu' | 'mem' }) {
  const m = useContext(MetricsCtx)
  return m ? <MetricCell s={p.s} view={m.view} which={p.which} nodes={m.nodes} /> : null
}

function pct(v: number, of: number) {
  if (!of) return ''
  return `${Math.round((v / of) * 100)}%`
}

function MetricCell({ s, view, which, nodes }: { s: Summary; view: MetricsView; which: 'cpu' | 'mem'; nodes: boolean }) {
  const ser = view.series(s.ref?.context ?? '', s.ref?.namespace ?? '', s.ref?.name ?? '')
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

function AgeOf({ s, column }: { s: Summary; column: TableColumn }) {
  return <span className="tabular-nums text-fg-muted">{column.text(s, { now: useAgeClock() })}</span>
}

export interface CellOpts {
  /** Kind of every row (undefined when rows mix kinds). */
  kind?: string
  /** The letters to highlight in names. */
  query: string
  outOfScope: (namespace: string) => boolean
}

/** Draws the cells of a table: a column says what a cell holds, this says how it looks. */
export function cellRenderer(o: CellOpts): (c: TableColumn, s: Summary) => ReactNode {
  const events = isEventTable(o.kind)
  return (c, s) => {
    if (c.type === ColumnType.AGE) return <AgeOf s={s} column={c} />
    if (c.key === 'cpu' || c.key === 'mem') {
      // A custom resource may have a column of that name.
      if (!s.fields[c.key]) return <MetricCellLive s={s} which={c.key} />
    }
    const v = c.text(s, NO_ENV)
    const warn = s.fields.type === 'Warning'
    switch (c.key) {
      case 'name': {
        const ns = s.ref?.namespace ?? ''
        return (
          <span className="flex min-w-0 items-center gap-2">
            <HealthDot health={healthName(s.health)} pulse />
            <span className={cn('mono truncate', s.deleting && 'text-fg-subtle line-through decoration-fg-subtle/50')}>
              <Highlight text={v} query={o.query} />
            </span>
            {!!ns && o.outOfScope(ns) && <span className="shrink-0 rounded border border-border-strong px-1 text-2xs text-fg-muted">{ns}</span>}
          </span>
        )
      }
      case 'context':
        return <ContextCell context={v} />
      case 'kind':
      case 'namespace':
        return <span className="truncate text-fg-muted">{v}</span>
      case 'status':
        return <span className={cn('truncate', s.deleting ? 'text-fg-subtle' : healthTextClass(healthName(s.health)))}>{v}</span>
      case 'restarts':
        return <span className={cn('truncate tabular-nums', Number(v) > 5 && 'text-warning')}>{v}</span>
      case 'type':
        if (warn) return <span className="truncate font-medium text-warning">{v}</span>
        break
      case 'reason':
        if (events && warn) {
          return (
            <span className="flex min-w-0 items-center gap-1.5 text-warning">
              <HealthDot health="warning" />
              <span className="truncate">{v}</span>
            </span>
          )
        }
        break
      case 'metrics': {
        const values = metricValues(v)
        if (values) return <span className="truncate tabular-nums" title={v.replaceAll(', ', '\n')}>{values}</span>
        break
      }
    }
    const muted = c.key === 'message' ? !(events && warn) : events && (c.key === 'type' || c.key === 'object')
    return (
      <span className={cn('truncate', c.align === 'right' && 'tabular-nums', muted && 'text-fg-muted', events && c.key === 'object' && 'mono')} title={v.length > 16 ? v : undefined}>
        {v}
      </span>
    )
  }
}

/** For the cells that depend on their row only. */
const NO_ENV = { now: 0 }
