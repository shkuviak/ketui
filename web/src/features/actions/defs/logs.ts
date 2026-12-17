import { toast } from 'sonner'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { isPod } from '@/lib/k8s'
import { Capability } from '@/store/capabilities'
import { openWorkloadLogs } from '@/features/logs/workloadLogs'
import { selFromSummary } from '../navigate'
import { label, openDock, plural, splitBy } from '../helpers'
import type { SelRef } from '@/store/tabs'
import type { ActionDef } from '../types'

/**
 * The container whose logs explain a Pod's trouble: crashing or failing first, then not ready after
 * restarts; '' (the default container) when all are fine or there is only one.
 */
export function troubledContainer(s: Summary): string {
  if (s.detail.case !== 'pod') return ''
  const cs = s.detail.value.containers.filter((c) => !c.init)
  if (cs.length < 2) return ''
  const failing = (state: string) => state !== 'running' && state !== 'waiting:ContainerCreating' && state !== 'waiting:PodInitializing' && state !== 'terminated:Completed'
  return (cs.find((c) => failing(c.state)) ?? cs.find((c) => !c.ready && c.restarts > 0))?.name ?? ''
}

/**
 * A Pod's logs, or a workload's (one pod, or all interleaved); on a Selection, all interleaved: one
 * Logs Pane per Context, as a log stream reads from one cluster.
 */
export const logs: ActionDef = {
  id: 'logs',
  keys: ['l'],
  label: 'Logs',
  mutating: false,
  needs: Capability.LOGS,
  run: ({ tab, target, summary }) => {
    if (isPod(target.kind)) openDock(tab, { type: 'logs', target, opts: { container: troubledContainer(summary) } }, { preview: true })
    else void openWorkloadLogs(tab.id, target)
  },
  bulk: (b) => {
    const { yes, no } = splitBy(b, Capability.LOGS)
    if (!yes.length) {
      toast('No logs for the selection', { description: 'Logs need pods or workloads.' })
      return
    }
    if (no.length) toast(`Skipped ${plural(no.length, 'resource')} without logs`, { description: no.map(label).join(', ') })
    const byContext = new Map<string, SelRef[]>()
    for (const s of yes.map(selFromSummary)) byContext.set(s.context, [...(byContext.get(s.context) ?? []), s])
    for (const [first, ...rest] of byContext.values()) {
      openDock(b.tab, { type: 'logs', target: first, opts: rest.length ? { container: '', refs: rest } : { container: '' } })
    }
  },
}
