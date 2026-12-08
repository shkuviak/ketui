import { create } from '@bufbuild/protobuf'
import { toast } from 'sonner'
import { WatchRequestSchema, type WatchRequest } from '@/gen/ketui/v1/services_pb'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { kindKey } from '@/lib/k8s'
import { acquireFeed, feedKey } from '@/store/feed'
import { tabActions, type SelRef } from '@/store/tabs'
import { ui } from '@/store/ui'
import { refFromSel } from '@/features/actions/navigate'

/** Feed of the pods of a workload (shared by the pod picker and the pre-check below). */
export function workloadPodsFeed(context: string, target: SelRef): { key: string; make: () => WatchRequest } {
  return {
    key: feedKey({ context, namespaces: [], selector: { related: { from: target.uid, kind: kindKey(target.kind), relation: 'pods' } } }),
    make: () => create(WatchRequestSchema, { context, namespaces: [], selector: { case: 'related', value: { from: refFromSel(context, target), relation: 'pods' } } }),
  }
}

/** Resolves once the feed holds a complete snapshot (or failed / timed out). */
function podsOf(context: string, target: SelRef, timeoutMs = 4000): Promise<Summary[]> {
  const { key, make } = workloadPodsFeed(context, target)
  const { feed, release } = acquireFeed(key, make)
  return new Promise((resolve) => {
    let unsub = () => {}
    const finish = () => {
      clearTimeout(timer)
      unsub()
      release()
      resolve([...feed.state.items.values()])
    }
    const check = () => {
      const st = feed.state.status
      if (feed.state.synced || st === 'forbidden' || st === 'auth' || st === 'notfound') finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    unsub = feed.subscribe(check)
    check()
  })
}

/**
 * `l` on a workload (US-8.3): no pods → a toast; one pod → its logs directly;
 * several → the pod picker (one pod, or all interleaved).
 */
export async function openWorkloadLogs(tabId: string, context: string, target: SelRef) {
  const pods = await podsOf(context, target)
  if (pods.length === 0) {
    toast(`No pods for ${target.kind.kind.toLowerCase()}/${target.name}`)
    return
  }
  if (pods.length === 1) {
    tabActions.openDock(tabId, { type: 'logs', target, opts: { container: '', pod: pods[0].ref?.name } })
    return
  }
  ui.dialog({ type: 'logs-pod', tabId, context, target })
}
