import { toast } from 'sonner'
import { recordAction, recordBulk } from '@/features/journal/record'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { hasLogs, isCronJob, isNode, isSecret, isPod, isRestartable, isScalable, kubectlRef, toKindId, type KindId } from '@/lib/k8s'
import { copyText } from '@/lib/utils'
import { useCluster } from '@/store/cluster'
import { sameSel, tabActions, type DockKind, type DockOpts, type SelRef, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { findSummaryInFeeds } from '@/store/feed'
import { refFromSel, selFromRef, selFromSummary } from './navigate'
import { startShell } from '@/features/terminal/preflight'
import { askConfirmName, bulkConfirmName, ensureWritable, writableTargets } from './protection'
import { openWorkloadLogs } from '@/features/logs/workloadLogs'
import { runBulk, type BulkItemState, type BulkResult } from './bulk'
import { showBulkToast } from './bulkToast'
import { beginPortForward, canPortForward } from '@/features/portforward/portforward'
import type { BulkMutation, BulkTarget } from '@/store/ui'
import type { BindingSpec } from '@/keys/keys'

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

/** The actions that apply to a kind; with `readOnly`, without the mutating ones (menus, hints). */
export function actionsFor(kind: KindId | undefined, readOnly: boolean): ActionDef[] {
  if (!kind) return []
  return ACTIONS.filter((a) => a.applies(kind) && !(readOnly && a.mutating))
}

function kindOf(s: Summary): KindId {
  return toKindId(s.ref?.kind ?? { group: '', version: '', kind: '' })
}

/**
 * The key bindings of the actions on a Pane's cursor row and, when rows are marked, on its
 * Selection (user-specs §7.6). Only actions that apply are bound. A mutating action in a read-only
 * Context stays bound but hidden: its key shows the read-only toast (US-12.3). With a Selection,
 * bulk actions take their keys, and the cursor row keeps the single-target ones (y, e, g, Shell…).
 */
export function actionBindings(tab: Tab, row: Summary | undefined, o: { readOnly: boolean; marked?: Summary[]; markedReadOnly?: boolean }): BindingSpec[] {
  const marked = o.marked ?? []
  const bulk = marked.length > 0
  const bulkDefs = bulk ? bulkActionsFor(marked.map(kindOf), false) : []
  const bulkKeys = new Set(bulkDefs.flatMap((a) => a.keys))
  const single = row ? actionsFor(kindOf(row), false) : []
  const singleDefs = bulk ? single.filter((a) => !BULK_ACTION_IDS.has(a.id) && !a.keys.some((k) => bulkKeys.has(k))) : single
  return [
    ...singleDefs.map(
      (a): BindingSpec => ({
        keys: a.keys,
        description: bulk ? `${a.label} (cursor row)` : a.label,
        group: 'Actions',
        hidden: o.readOnly && a.mutating,
        handler: () => {
          if (row) runAction(a.id, tab, row)
        },
      }),
    ),
    ...bulkDefs.map(
      (a): BindingSpec => ({
        keys: a.keys,
        description: `${a.label} (${marked.length} selected)`,
        group: 'Selection',
        hidden: !!o.markedReadOnly && a.mutating,
        handler: () => runBulkAction(a.id, tab, marked),
      }),
    ),
  ]
}

function openDock(tab: Tab, type: DockKind, target: SelRef, opts: DockOpts = {}) {
  tabActions.openDock(tab.id, { type, target, opts })
}

/**
 * Runs an action on a resource of a Tab. `summary` gives access to details (containers, replicas).
 * An action that doesn't apply to the resource's kind is refused (false), whoever asks.
 */
export function runAction(id: ActionId, tab: Tab, summary: Summary): boolean {
  const target = selFromSummary(summary)
  const def = ACTIONS.find((a) => a.id === id)
  if (!def?.applies(target.kind)) return false
  if (def.mutating && !ensureWritable(target.context)) return true
  dispatch(id, tab, summary, target)
  return true
}

function dispatch(id: ActionId, tab: Tab, summary: Summary, target: SelRef) {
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
      if (existing && sameSel(existing.target, target)) {
        tabActions.closeDock(tab.id, existing.id)
        return
      }
      tabActions.openDock(tab.id, { type: 'graph', target, opts: {} }, { replaceSameType: true })
      return
    }
    case 'logs':
      if (isPod(target.kind)) openDock(tab, 'logs', target, { container: '' })
      else void openWorkloadLogs(tab.id, target)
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
      ui.dialog({ type: 'debug', tabId: tab.id, target, containers, namespace })
      return
    }
    case 'scale': {
      const current = summary.detail.case === 'workload' ? summary.detail.value.desired : 0
      ui.dialog({ type: 'scale', tabId: tab.id, target, current })
      return
    }
    case 'restart':
      ui.dialog({ type: 'restart', tabId: tab.id, target })
      return
    case 'port-forward':
      void beginPortForward(tab, target)
      return
    case 'cordon': {
      // Toggles read the live state: the row may not have re-rendered since the last toggle.
      const live = findSummaryInFeeds(target) ?? summary
      const cordoned = live.detail.case === 'node' && live.detail.value.unschedulable
      void requestCordon(tab.id, target, !cordoned)
      return
    }
    case 'drain':
      ui.dialog({ type: 'drain', tabId: tab.id, targets: [target] })
      return
    case 'trigger':
      void requestTrigger(tab.id, target)
      return
    case 'suspend':
      void requestSuspend(tab.id, target, (findSummaryInFeeds(target) ?? summary).fields['suspend'] !== 'true')
      return
    case 'delete':
      ui.dialog({ type: 'delete', tabId: tab.id, target })
      return
    case 'copy-name':
      void copyText(target.name).then((ok) => (ok ? toast.success(`Copied ${target.name}`) : toast.error('Clipboard unavailable')))
      return
    case 'copy-ref': {
      const text = kubectlRef(useCluster.getState().kinds[target.context] ?? [], refFromSel(target))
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
export async function requestCordon(tabId: string, target: SelRef, cordon: boolean) {
  const verb = cordon ? 'cordon' : 'uncordon'
  const confirmName = await askConfirmName(tabId, target, verb)
  if (confirmName === null) return
  await doCordon(target, cordon, confirmName)
}

export async function doCordon(target: SelRef, cordon: boolean, confirmName: string) {
  try {
    const res = await api().nodes.cordon({ ref: refFromSel(target), unschedulable: cordon, confirmName })
    const what = `${cordon ? 'Cordoned' : 'Uncordoned'} ${target.name}`
    const description = !res.changed ? `It already was ${cordon ? 'unschedulable' : 'schedulable'}.` : cordon ? 'No new pods are scheduled on it.' : 'Pods can be scheduled on it again.'
    // Undo needs no new confirmation in a Protected Context: it reuses the name just typed.
    toast.success(what, { description, action: res.changed ? { label: 'Undo', onClick: () => void doCordon(target, !cordon, confirmName) } : undefined })
    recordAction(target, `${cordon ? 'Cordoned' : 'Uncordoned'} {}`, `${cordon ? 'cordon' : 'uncordon'} {}`)
    return true
  } catch (e) {
    toast.error(`${cordon ? 'Cordon' : 'Uncordon'} ${target.name} failed`, { description: errorMessage(e) })
    recordAction(target, `${cordon ? 'Cordoned' : 'Uncordoned'} {}`, `${cordon ? 'cordon' : 'uncordon'} {}`, errorMessage(e))
    return false
  }
}

/**
 * Run a CronJob now (US-7.11): no dialog (nothing is overwritten, the Job can be deleted), except
 * the type-the-name confirmation in a Protected Context. The toast opens the new Job's logs.
 */
export async function requestTrigger(tabId: string, target: SelRef) {
  const confirmName = await askConfirmName(tabId, target, 'run')
  if (confirmName === null) return
  try {
    const res = await api().cronJobs.trigger({ ref: refFromSel(target), confirmName })
    const job = selFromRef(res.job!)
    toast.success(`Started job/${job.name}`, {
      description: `From cronjob/${target.name}.`,
      action: { label: 'Logs', onClick: () => tabActions.openDock(tabId, { type: 'logs', target: job, opts: { container: '' } }) },
    })
    recordAction(target, `Ran {} now (job/${job.name})`, `create job ${job.name} --from={}`)
    return true
  } catch (e) {
    toast.error(`Run ${target.name} failed`, { description: errorMessage(e) })
    recordAction(target, 'Ran {} now', 'create job --from={}', errorMessage(e))
    return false
  }
}

/** Suspend / resume a CronJob (US-7.11), toggled with one key like cordon; the toast offers Undo. */
export async function requestSuspend(tabId: string, target: SelRef, suspend: boolean) {
  const confirmName = await askConfirmName(tabId, target, suspend ? 'suspend' : 'resume')
  if (confirmName === null) return
  await doSuspend(target, suspend, confirmName)
}

export async function doSuspend(target: SelRef, suspend: boolean, confirmName: string) {
  try {
    const res = await api().cronJobs.suspend({ ref: refFromSel(target), suspend, confirmName })
    const description = !res.changed ? `It already was ${suspend ? 'suspended' : 'running on schedule'}.` : suspend ? 'No new Jobs are scheduled; running ones go on.' : 'Jobs are scheduled again.'
    toast.success(`${suspend ? 'Suspended' : 'Resumed'} ${target.name}`, {
      description,
      action: res.changed ? { label: 'Undo', onClick: () => void doSuspend(target, !suspend, confirmName) } : undefined,
    })
    recordAction(target, `${suspend ? 'Suspended' : 'Resumed'} {}`, `patch {} -p '{"spec":{"suspend":${suspend}}}'`)
    return true
  } catch (e) {
    toast.error(`${suspend ? 'Suspend' : 'Resume'} ${target.name} failed`, { description: errorMessage(e) })
    recordAction(target, `${suspend ? 'Suspended' : 'Resumed'} {}`, `patch {} -p '{"spec":{"suspend":${suspend}}}'`, errorMessage(e))
    return false
  }
}

function label(t: SelRef) {
  return `${t.kind.kind.toLowerCase()}/${t.name}`
}

export async function doDelete(target: SelRef, confirmName: string) {
  try {
    await api().resources.delete({ ref: refFromSel(target), confirmName })
    toast.success(`Deleted ${label(target)}`, { description: target.namespace ? `in ${target.namespace}` : undefined })
    recordAction(target, 'Deleted {}', 'delete {}')
    return true
  } catch (e) {
    toast.error(`Delete ${label(target)} failed`, { description: errorMessage(e) })
    recordAction(target, 'Deleted {}', 'delete {}', errorMessage(e))
    return false
  }
}

export async function doScale(target: SelRef, replicas: number, confirmName: string) {
  try {
    await api().resources.scale({ ref: refFromSel(target), replicas, confirmName })
    toast.success(`Scaled ${label(target)} to ${replicas}`)
    recordAction(target, `Scaled {} to ${replicas}`, `scale {} --replicas=${replicas}`)
    return true
  } catch (e) {
    toast.error(`Scale ${label(target)} failed`, { description: errorMessage(e) })
    recordAction(target, `Scaled {} to ${replicas}`, `scale {} --replicas=${replicas}`, errorMessage(e))
    return false
  }
}

export async function doRestart(target: SelRef, confirmName: string) {
  try {
    await api().resources.restart({ ref: refFromSel(target), confirmName })
    toast.success(`Restarting ${label(target)}`, { description: 'Progress shows in the row status.' })
    recordAction(target, 'Restarted {}', 'rollout restart {}')
    return true
  } catch (e) {
    toast.error(`Restart ${label(target)} failed`, { description: errorMessage(e) })
    recordAction(target, 'Restarted {}', 'rollout restart {}', errorMessage(e))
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

/**
 * Runs a bulk action on the marked rows of a Pane. The rows may come from several Contexts (a
 * fleet Tab): each request goes to its row's Context, and a mutation skips the rows of read-only
 * Contexts.
 */
export function runBulkAction(id: ActionId, tab: Tab, marked: Summary[]) {
  const def = ACTIONS.find((a) => a.id === id)
  let items = marked
  if (def?.mutating) {
    const { writable, readOnly } = writableTargets(marked.map(selFromSummary))
    if (!writable.length) return
    if (readOnly.length) {
      const ro = new Set(readOnly.map((t) => t.context))
      items = marked.filter((s) => !ro.has(s.ref?.context ?? ''))
      toast(`Skipped ${plural(readOnly.length, 'resource')} in read-only Contexts`, { description: [...ro].join(', ') })
    }
  }
  const sels = items.map(selFromSummary)
  const split = (ok: (k: KindId) => boolean) => {
    const yes: Summary[] = []
    const no: SelRef[] = []
    items.forEach((s, i) => (ok(sels[i].kind) ? yes.push(s) : no.push(sels[i])))
    return { yes, no }
  }
  switch (id) {
    case 'delete':
      ui.dialog({ type: 'bulk', tabId: tab.id, action: 'delete', targets: sels.map((sel) => ({ sel })), skipped: [] })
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
      ui.dialog({ type: 'bulk', tabId: tab.id, action: id, targets, skipped: no })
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
        ui.dialog({ type: 'drain', tabId: tab.id, targets: nodes })
        return
      }
      // Cordon them all, unless they all are cordoned already: then uncordon them.
      const allCordoned = yes.every((s) => s.detail.case === 'node' && s.detail.value.unschedulable)
      ui.dialog({ type: 'bulk', tabId: tab.id, action: allCordoned ? 'uncordon' : 'cordon', targets: nodes.map((sel) => ({ sel })), skipped: no })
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
      const kinds = useCluster.getState().kinds
      const text = sels.map((s) => kubectlRef(kinds[s.context] ?? [], refFromSel(s))).join('\n')
      void copyText(text).then((ok) => (ok ? toast.success(`Copied ${plural(sels.length, 'kubectl reference')}`) : toast.error('Clipboard unavailable')))
      return
    }
    default:
      // Single-target actions use the cursor row (handled by the caller).
      return
  }
}

const BULK_KUBECTL: Record<BulkMutation, (replicas: number) => string> = {
  delete: () => 'delete {}',
  restart: () => 'rollout restart {}',
  scale: (n) => `scale {} --replicas=${n}`,
  cordon: () => 'cordon {}',
  uncordon: () => 'uncordon {}',
}
const DONE: Record<BulkMutation, string> = { delete: 'Deleted', restart: 'Restarted', scale: 'Scaled', cordon: 'Cordoned', uncordon: 'Uncordoned' }

/**
 * Executes a confirmed bulk mutation, ≤ 4 requests at a time, each in its target's Context. A
 * target in a Protected Context carries its own name as `confirm_name` (the user confirmed the
 * whole batch with the `delete 5` phrase). Partial failures never abort the rest; a summary toast
 * follows.
 */
export async function executeBulk(
  action: BulkMutation,
  targets: BulkTarget[],
  opts: { replicas?: number; onItem?: (index: number, state: BulkItemState, error?: string) => void; skipped?: number } = {},
): Promise<BulkResult<SelRef>[]> {
  const resources = api().resources
  const results = await runBulk(
    targets.map((t) => t.sel),
    (sel) => {
      const ref = refFromSel(sel)
      const confirmName = bulkConfirmName(sel)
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
  recordBulk(DONE[action], results, BULK_KUBECTL[action](opts.replicas ?? 0))
  return results
}
