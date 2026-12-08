import { useMemo } from 'react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { formatBytes, formatCpu, isPod, NODE, sameKind } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { useFeed } from '@/store/feed'
import { metricsKey, useMetrics, type Series } from '@/store/metrics'
import type { SelRef, Tab } from '@/store/tabs'
import { workloadPodsFeed } from '@/features/logs/workloadLogs'
import { EmptyState } from '@/features/panes/ResourcePane'

/** Sums series aligned on their latest samples. */
function sumSeries(list: Series[]): Series {
  const n = Math.max(0, ...list.map((s) => s.t.length))
  const out: Series = { t: [], cpu: [], mem: [] }
  for (let i = 0; i < n; i++) {
    let cpu = 0
    let mem = 0
    let t = 0
    for (const s of list) {
      const j = s.t.length - n + i
      if (j < 0) continue
      cpu += s.cpu[j]
      mem += s.mem[j]
      t = Math.max(t, s.t[j])
    }
    out.t.push(t)
    out.cpu.push(cpu)
    out.mem.push(mem)
  }
  return out
}

function Chart({ label, values, format, tone, reference, refLabel }: { label: string; values: number[]; format: (v: number) => string; tone: string; reference?: number; refLabel?: string }) {
  const last = values.length ? values[values.length - 1] : 0
  const peak = values.length ? Math.max(...values) : 0
  const top = Math.max(peak, reference ?? 0) * 1.15 || 1
  const W = 100
  const H = 40
  const step = values.length > 1 ? W / (values.length - 1) : W
  let d = ''
  values.forEach((v, i) => {
    d += `${i ? 'L' : 'M'}${(i * step).toFixed(2)},${(H - (v / top) * H).toFixed(2)}`
  })
  const refY = reference ? H - (reference / top) * H : undefined
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 px-3 py-2">
      <div className="flex items-baseline gap-2">
        <span className="text-2xs font-medium tracking-wide text-fg-subtle uppercase">{label}</span>
        <span className="text-sm font-semibold tabular-nums">{values.length ? format(last) : '–'}</span>
        <span className="text-2xs text-fg-subtle tabular-nums">peak {values.length ? format(peak) : '–'}</span>
        <span className="flex-1" />
        {reference ? (
          <span className="text-2xs text-fg-subtle tabular-nums">
            {Math.round((last / reference) * 100)}% of {refLabel} {format(reference)}
          </span>
        ) : null}
      </div>
      <div className={cn('relative min-h-[40px] flex-1 rounded-md border border-border bg-bg-subtle', tone)}>
        {values.length > 1 ? (
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" aria-label={`${label} over time`}>
            {refY !== undefined && <line x1={0} x2={W} y1={refY} y2={refY} stroke="currentColor" strokeOpacity={0.35} strokeDasharray="2 2" vectorEffect="non-scaling-stroke" />}
            <path d={`${d}L${W},${H}L0,${H}Z`} fill="currentColor" opacity={0.12} />
            <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-fg-subtle">Collecting samples…</div>
        )}
      </div>
    </div>
  )
}

/** `metrics` Pane View: CPU and memory over time for a pod, a node, or the sum of a workload's pods. */
export default function MetricsView({ tab, target, summary, active }: { tab: Tab; target: SelRef; summary?: Summary; active: boolean }) {
  const node = sameKind(target.kind, NODE)
  const pod = isPod(target.kind)
  const pods = workloadPodsFeed(tab.context, target)
  const feed = useFeed(!node && !pod ? pods.key : null, pods.make)
  const metrics = useMetrics(tab.context, node ? [] : [target.namespace], node, active)
  const podNames = useMemo(
    () => (feed ? [...feed.state.items.values()].map((s) => s.ref?.name ?? '') : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feed, feed?.state.version],
  )
  const series = useMemo(() => {
    if (node || pod) return metrics.series.get(metricsKey(node ? '' : target.namespace, target.name))
    const list = podNames.map((n) => metrics.series.get(metricsKey(target.namespace, n))).filter((s): s is Series => !!s)
    return list.length ? sumSeries(list) : undefined
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metrics.version, metrics.series, podNames, node, pod, target.namespace, target.name])

  if (metrics.status === 'unavailable') {
    return <EmptyState title="Metrics aren’t available">No metrics-server in {tab.context}.</EmptyState>
  }
  let cpuRef: number | undefined
  let memRef: number | undefined
  let refLabel = 'request'
  if (summary?.detail.case === 'pod') {
    cpuRef = Number(summary.detail.value.requests?.cpuMillis ?? 0n) || undefined
    memRef = Number(summary.detail.value.requests?.memoryBytes ?? 0n) || undefined
  } else if (summary?.detail.case === 'node') {
    cpuRef = Number(summary.detail.value.allocatable?.cpuMillis ?? 0n) || undefined
    memRef = Number(summary.detail.value.allocatable?.memoryBytes ?? 0n) || undefined
    refLabel = 'allocatable'
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      {!node && !pod && (
        <div className="px-3 pt-2 text-2xs text-fg-subtle">
          Sum of {podNames.length} pod{podNames.length === 1 ? '' : 's'}
        </div>
      )}
      <Chart label="CPU" values={series?.cpu ?? []} format={formatCpu} tone="text-accent" reference={cpuRef} refLabel={refLabel} />
      <Chart label="Memory" values={series?.mem ?? []} format={formatBytes} tone="text-progressing" reference={memRef} refLabel={refLabel} />
    </div>
  )
}
