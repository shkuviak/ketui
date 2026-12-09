import { toast } from 'sonner'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { hasLogs, isCronJob, isNode, isSecret, isPod, isRestartable, isScalable, kubectlRef, type KindId } from '@/lib/k8s'
import { copyText } from '@/lib/utils'
import { useCluster } from '@/store/cluster'
import { tabActions, type DockKind, type DockOpts, type SelRef, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { findSummaryInFeeds } from '@/store/feed'
import { refFromSel, selFromRef, selFromSummary } from './navigate'
import { startShell } from '@/features/terminal/preflight'
import { askConfirmName, bulkConfirmName, ensureWritable, protectionOf } from './protection'
import { openWorkloadLogs } from '@/features/logs/workloadLogs'
import { runBulk, type BulkItemState, type BulkResult } from './bulk'
import { showBulkToast } from './bulkToast'
import { beginPortForward, canPortForward } from '@/features/portforward/portforward'
import type { BulkMutation, BulkTarget } from '@/store/ui'

export type ActionId =
  | 'yaml'
  | 'decode'
  | 'describe'
  | 'edit'
  | 'logs'
  | 'shell'
  | 'shell-choose'
  | 'debug'
  | 'scale'
  | 'restart'
  | 'port-forward'
  | 'cordon'
  | 'drain'
  | 'trigger'
  | 'suspend'
  | 'delete'
  | 'graph'
  | 'copy-name'
  | 'copy-ref'

export interface ActionDef {
  id: ActionId
  keys: string[]
  label: string
  /** Mutating actions are hidden in read-only Contexts (US-12.3). */
  mutating: boolean
  applies: (k: KindId) => boolean
}

const all = () => true

/** Per-kind actions (user-specs §7). Key `s` is Shell on pods and Scale on scalable kinds. */
export const ACTIONS: ActionDef[] = [
  { id: 'yaml', keys: ['y'], label: 'View YAML', mutating: false, applies: all },
  { id: 'decode', keys: ['x'], label: 'View decoded Secret', mutating: false, applies: isSecret },
  { id: 'describe', keys: ['d'], label: 'Describe', mutating: false, applies: all },
  { id: 'edit', keys: ['e'], label: 'Edit YAML', mutating: true, applies: all },
  { id: 'logs', keys: ['l'], label: 'Logs', mutating: false, applies: hasLogs },
  { id: 'shell', keys: ['s'], label: 'Shell', mutating: true, applies: isPod },
  { id: 'shell-choose', keys: ['S'], label: 'Shell (choose container / command)', mutating: true, applies: isPod },
  // Debug container (US-9.3): an ephemeral container in a Pod, a throwaway pod on a Node.
  { id: 'debug', keys: ['b'], label: 'Debug container', mutating: true, applies: (k) => isPod(k) || isNode(k) },
  { id: 'scale', keys: ['s'], label: 'Scale', mutating: true, applies: isScalable },
  { id: 'restart', keys: ['r'], label: 'Rollout restart', mutating: true, applies: isRestartable },
  // Exec-like: refused in read-only Contexts, type-the-name in Protected ones (user-specs §17).
  { id: 'port-forward', keys: ['F'], label: 'Port-forward', mutating: true, applies: canPortForward },
  // Nodes (user-specs §7.9): `u` cordons a schedulable Node and uncordons a cordoned one.
  { id: 'cordon', keys: ['u'], label: 'Cordon / uncordon', mutating: true, applies: isNode },
  { id: 'drain', keys: ['D'], label: 'Drain', mutating: true, applies: isNode },
  // CronJobs (user-specs US-7.11): `u` suspends a running CronJob and resumes a suspended one.
  { id: 'trigger', keys: ['t'], label: 'Run now (create a Job)', mutating: true, applies: isCronJob },
  { id: 'suspend', keys: ['u'], label: 'Suspend / resume', mutating: true, applies: isCronJob },
  { id: 'delete', keys: ['ctrl+d'], label: 'Delete', mutating: true, applies: all },
  { id: 'graph', keys: ['g'], label: 'Toggle Graph', mutating: false, applies: all },
  { id: 'copy-name', keys: ['c'], label: 'Copy name', mutating: false, applies: all },
  { id: 'copy-ref', keys: ['C'], label: 'Copy kubectl reference', mutating: false, applies: all },
]

export function actionsFor(kind: KindId | undefined, readOnly: boolean): ActionDef[] {
  if (!kind) return []
  return ACTIONS.filter((a) => a.applies(kind) && !(readOnly && a.mutating))
}

function openDock(tab: Tab, type: DockKind, target: SelRef, opts: DockOpts = {}) {
  tabActions.openDock(tab.id, { type, target, opts })
}

/** Runs an action on a resource of a Tab. `summary` gives access to details (containers, replicas). */
export function runAction(id: ActionId, tab: Tab, summary: Summary) {
  const target = selFromSummary(summary)
  const def = ACTIONS.find((a) => a.id === id)
  if (def?.mutating && !ensureWritable(tab.context)) return
  switch (id) {
    case 'decode':
      openDock(tab, 'yaml', target, { decode: true })
      return
    case 'yaml':
    case 'describe':
    case 'edit':
      openDock(tab, id, target)
      return
    case 'graph': {
      const existing = tab.dock.panes.find((p) => p.type === 'graph')
      if (existing && existing.target.uid === target.uid) {
        tabActions.closeDock(tab.id, existing.id)
        return
      }
      tabActions.openDock(tab.id, { type: 'graph', target, opts: {} }, { replaceSameType: true })
      return
    }
    case 'logs':
      if (isPod(target.kind)) openDock(tab, 'logs', target, { container: '' })
      else void openWorkloadLogs(tab.id, tab.context, target)
      return
    case 'shell':
    case 'shell-choose': {
      const containers = summary.detail.case === 'pod' ? summary.detail.value.containers.filter((c) => !c.init).map((c) => c.name) : []
      void startShell(tab, target, id === 'shell-choose', containers)
      return
    }
    case 'debug': {
      const containers = summary.detail.case === 'pod' ? summary.detail.value.containers.filter((c) => !c.init).map((c) => c.name) : []
      const namespace = tab.namespaces.length === 1 ? tab.namespaces[0] : 'default'
      ui.dialog({ type: 'debug', tabId: tab.id, context: tab.context, target, containers, namespace })
      return
    }
    case 'scale': {
      const current = summary.detail.case === 'workload' ? summary.detail.value.desired : 0
      ui.dialog({ type: 'scale', tabId: tab.id, context: tab.context, target, current })
      return
    }
    case 'restart':
      ui.dialog({ type: 'restart', tabId: tab.id, context: tab.context, target })
      return
    case 'port-forward':
      void beginPortForward(tab, target)
      return
    case 'cordon': {
      // Toggles read the live state: the row may not have re-rendered since the last toggle.
      const live = findSummaryInFeeds(target.uid) ?? summary
      const cordoned = live.detail.case === 'node' && live.detail.value.unschedulable
      void requestCordon(tab.id, tab.context, target, !cordoned)
      return
    }
    case 'drain':
      ui.dialog({ type: 'drain', tabId: tab.id, context: tab.context, targets: [target] })
      return
    case 'trigger':
      void requestTrigger(tab.id, tab.context, target)
      return
    case 'suspend':
      void requestSuspend(tab.id, tab.context, target, (findSummaryInFeeds(target.uid) ?? summary).fields['suspend'] !== 'true')
      return
    case 'delete':
      ui.dialog({ type: 'delete', tabId: tab.id, context: tab.context, target })
      return
    case 'copy-name':
      void copyText(target.name).then((ok) => (ok ? toast.success(`Copied ${target.name}`) : toast.error('Clipboard unavailable')))
      return
    case 'copy-ref': {
      const text = kubectlRef(useCluster.getState().kinds[tab.context] ?? [], refFromSel(tab.context, target))
      void copyText(text).then((ok) => (ok ? toast.success('Copied kubectl reference', { description: text }) : toast.error('Clipboard unavailable')))
      return
    }
  }
}

// ---------- mutations (called from dialogs once confirmed) ----------

/**
 * Cordon / uncordon one Node (US-7.9): no dialog (it's undone with the same key), except the
 * type-the-name confirmation in a Protected Context. The toast offers Undo.
 */
export async function requestCordon(tabId: string, context: string, target: SelRef, cordon: boolean) {
  const verb = cordon ? 'cordon' : 'uncordon'
  const confirmName = await askConfirmName(tabId, context, target, verb)
  if (confirmName === null) return
  await doCordon(context, target, cordon, confirmName)
}

export async function doCordon(context: string, target: SelRef, cordon: boolean, confirmName: string) {
  try {
    const res = await api().nodes.cordon({ ref: refFromSel(context, target), unschedulable: cordon, confirmName })
    const what = `${cordon ? 'Cordoned' : 'Uncordoned'} ${target.name}`
    const description = !res.changed ? `It already was ${cordon ? 'unschedulable' : 'schedulable'}.` : cordon ? 'No new pods are scheduled on it.' : 'Pods can be scheduled on it again.'
    // Undo needs no new confirmation in a Protected Context: it reuses the name just typed.
    toast.success(what, { description, action: res.changed ? { label: 'Undo', onClick: () => void doCordon(context, target, !cordon, confirmName) } : undefined })
    return true
  } catch (e) {
    toast.error(`${cordon ? 'Cordon' : 'Uncordon'} ${target.name} failed`, { description: errorMessage(e) })
    return false
  }
}

/**
 * Run a CronJob now (US-7.11): no dialog (nothing is overwritten, the Job can be deleted), except
 * the type-the-name confirmation in a Protected Context. The toast opens the new Job's logs.
 */
export async function requestTrigger(tabId: string, context: string, target: SelRef) {
  const confirmName = await askConfirmName(tabId, context, target, 'run')
  if (confirmName === null) return
  try {
    const res = await api().cronJobs.trigger({ ref: refFromSel(context, target), confirmName })
    const job = selFromRef(res.job!)
    toast.success(`Started job/${job.name}`, {
      description: `From cronjob/${target.name}.`,
      action: { label: 'Logs', onClick: () => tabActions.openDock(tabId, { type: 'logs', target: job, opts: { container: '' } }) },
    })
    return true
  } catch (e) {
    toast.error(`Run ${target.name} failed`, { description: errorMessage(e) })
    return false
  }
}

/** Suspend / resume a CronJob (US-7.11), toggled with one key like cordon; the toast offers Undo. */
export async function requestSuspend(tabId: string, context: string, target: SelRef, suspend: boolean) {
  const confirmName = await askConfirmName(tabId, context, target, suspend ? 'suspend' : 'resume')
  if (confirmName === null) return
  await doSuspend(context, target, suspend, confirmName)
}

export async function doSuspend(context: string, target: SelRef, suspend: boolean, confirmName: string) {
  try {
    const res = await api().cronJobs.suspend({ ref: refFromSel(context, target), suspend, confirmName })
    const description = !res.changed ? `It already was ${suspend ? 'suspended' : 'running on schedule'}.` : suspend ? 'No new Jobs are scheduled; running ones go on.' : 'Jobs are scheduled again.'
    toast.success(`${suspend ? 'Suspended' : 'Resumed'} ${target.name}`, {
      description,
      action: res.changed ? { label: 'Undo', onClick: () => void doSuspend(context, target, !suspend, confirmName) } : undefined,
    })
    return true
  } catch (e) {
    toast.error(`${suspend ? 'Suspend' : 'Resume'} ${target.name} failed`, { description: errorMessage(e) })
    return false
  }
}

function label(t: SelRef) {
  return `${t.kind.kind.toLowerCase()}/${t.name}`
}

export async function doDelete(context: string, target: SelRef, confirmName: string) {
  try {
    await api().resources.delete({ ref: refFromSel(context, target), confirmName })
    toast.success(`Deleted ${label(target)}`, { description: target.namespace ? `in ${target.namespace}` : undefined })
    return true
  } catch (e) {
    toast.error(`Delete ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}

export async function doScale(context: string, target: SelRef, replicas: number, confirmName: string) {
  try {
    await api().resources.scale({ ref: refFromSel(context, target), replicas, confirmName })
    toast.success(`Scaled ${label(target)} to ${replicas}`)
    return true
  } catch (e) {
    toast.error(`Scale ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}

export async function doRestart(context: string, target: SelRef, confirmName: string) {
  try {
    await api().resources.restart({ ref: refFromSel(context, target), confirmName })
    toast.success(`Restarting ${label(target)}`, { description: 'Progress shows in the row status.' })
    return true
  } catch (e) {
    toast.error(`Restart ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}

// ---------- bulk actions on a Selection (user-specs §7.6) ----------

/**
 * Actions that apply to every marked row. The others (y, e, d, g, Shell) stay
 * single-target and use the cursor row.
 */
export const BULK_ACTION_IDS: ReadonlySet<ActionId> = new Set<ActionId>(['delete', 'restart', 'scale', 'cordon', 'drain', 'logs', 'copy-name', 'copy-ref'])

/** Bulk actions offered for a Selection: an action is offered when it applies to at least one marked row. */
export function bulkActionsFor(kinds: KindId[], readOnly: boolean): ActionDef[] {
  return ACTIONS.filter((a) => BULK_ACTION_IDS.has(a.id) && !(readOnly && a.mutating) && kinds.some((k) => a.applies(k)))
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** Runs a bulk action on the marked rows of a Pane. */
export function runBulkAction(id: ActionId, tab: Tab, items: Summary[]) {
  const sels = items.map(selFromSummary)
  const def = ACTIONS.find((a) => a.id === id)
  if (def?.mutating && !ensureWritable(tab.context)) return
  const split = (ok: (k: KindId) => boolean) => {
    const yes: Summary[] = []
    const no: SelRef[] = []
    items.forEach((s, i) => (ok(sels[i].kind) ? yes.push(s) : no.push(sels[i])))
    return { yes, no }
  }
  switch (id) {
    case 'delete':
      ui.dialog({ type: 'bulk', tabId: tab.id, context: tab.context, action: 'delete', targets: sels.map((sel) => ({ sel })), skipped: [] })
      return
    case 'restart':
    case 'scale': {
      const { yes, no } = split(id === 'restart' ? isRestartable : isScalable)
      if (!yes.length) {
        toast.warning(`Nothing to ${id}`, {
          description: id === 'restart' ? 'Only deployments, statefulsets and daemonsets can be restarted.' : 'Only deployments, statefulsets and replicasets can be scaled.',
        })
        return
      }
      const targets: BulkTarget[] = yes.map((s) => ({ sel: selFromSummary(s), replicas: s.detail.case === 'workload' ? s.detail.value.desired : undefined }))
      ui.dialog({ type: 'bulk', tabId: tab.id, context: tab.context, action: id, targets, skipped: no })
      return
    }
    case 'cordon':
    case 'drain': {
      const { yes, no } = split(isNode)
      if (!yes.length) {
        toast.warning(`Nothing to ${id}`, { description: 'Only Nodes can be cordoned or drained.' })
        return
      }
      const nodes = yes.map(selFromSummary)
      if (id === 'drain') {
        if (no.length) toast(`Skipped ${plural(no.length, 'resource')} that aren't Nodes`)
        ui.dialog({ type: 'drain', tabId: tab.id, context: tab.context, targets: nodes })
        return
      }
      // Cordon them all, unless they all are cordoned already: then uncordon them.
      const allCordoned = yes.every((s) => s.detail.case === 'node' && s.detail.value.unschedulable)
      ui.dialog({ type: 'bulk', tabId: tab.id, context: tab.context, action: allCordoned ? 'uncordon' : 'cordon', targets: nodes.map((sel) => ({ sel })), skipped: no })
      return
    }
    case 'logs': {
      const { yes, no } = split(hasLogs)
      if (!yes.length) {
        toast('No logs for the selection', { description: 'Logs need pods or workloads.' })
        return
      }
      if (no.length) toast(`Skipped ${plural(no.length, 'resource')} without logs`, { description: no.map(label).join(', ') })
      const [first, ...rest] = yes.map(selFromSummary)
      openDock(tab, 'logs', first, rest.length ? { container: '', refs: rest } : { container: '' })
      return
    }
    case 'copy-name': {
      const text = sels.map((s) => s.name).join('\n')
      void copyText(text).then((ok) => (ok ? toast.success(`Copied ${plural(sels.length, 'name')}`) : toast.error('Clipboard unavailable')))
      return
    }
    case 'copy-ref': {
      const kinds = useCluster.getState().kinds[tab.context] ?? []
      const text = sels.map((s) => kubectlRef(kinds, refFromSel(tab.context, s))).join('\n')
      void copyText(text).then((ok) => (ok ? toast.success(`Copied ${plural(sels.length, 'kubectl reference')}`) : toast.error('Clipboard unavailable')))
      return
    }
    default:
      // Single-target actions use the cursor row (handled by the caller).
      return
  }
}

const DONE: Record<BulkMutation, string> = { delete: 'Deleted', restart: 'Restarted', scale: 'Scaled', cordon: 'Cordoned', uncordon: 'Uncordoned' }

/**
 * Executes a confirmed bulk mutation, ≤ 4 requests at a time. In a Protected
 * Context each request carries its own resource name as `confirm_name` (the
 * user confirmed the whole batch with the `delete 5` phrase). Partial failures
 * never abort the rest; a summary toast follows.
 */
export async function executeBulk(
  context: string,
  action: BulkMutation,
  targets: BulkTarget[],
  opts: { replicas?: number; onItem?: (index: number, state: BulkItemState, error?: string) => void; skipped?: number } = {},
): Promise<BulkResult<SelRef>[]> {
  const p = protectionOf(context)
  const resources = api().resources
  const results = await runBulk(
    targets.map((t) => t.sel),
    (sel) => {
      const ref = refFromSel(context, sel)
      const confirmName = bulkConfirmName(p, sel.name)
      if (action === 'delete') return resources.delete({ ref, confirmName })
      if (action === 'restart') return resources.restart({ ref, confirmName })
      if (action === 'cordon' || action === 'uncordon') return api().nodes.cordon({ ref, unschedulable: action === 'cordon', confirmName })
      return resources.scale({ ref, replicas: opts.replicas ?? 0, confirmName })
    },
    { onItem: opts.onItem },
  )
  const not = action === 'restart' ? 'restartable' : action === 'scale' ? 'scalable' : 'Nodes'
  const extra = opts.skipped ? `${plural(opts.skipped, 'resource')} skipped (not ${not}).` : undefined
  showBulkToast(DONE[action], results, { extra, suffix: action === 'scale' ? ` to ${plural(opts.replicas ?? 0, 'replica')}` : '' })
  return results
}
