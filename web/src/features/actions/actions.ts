import { toast } from 'sonner'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { toKindId } from '@/lib/k8s'
import { can, type KindInContext } from '@/store/capabilities'
import type { Tab } from '@/store/tabs'
import type { BindingSpec } from '@/keys/keys'
import { selFromSummary } from './navigate'
import { ensureWritable, writableTargets } from './protection'
import { plural } from './helpers'
import type { ActionDef, ActionId } from './types'
import type { ActionTargets } from './targets'
import { copyName, copyRef } from './defs/copy'
import { cordon, drain } from './defs/nodes'
import { debug } from './defs/debug'
import { del } from './defs/delete'
import { logs } from './defs/logs'
import { openUrl } from './defs/openUrl'
import { portForward } from './defs/portForward'
import { restart } from './defs/restart'
import { rollback } from './defs/rollback'
import { scale } from './defs/scale'
import { shell, shellChoose } from './defs/shell'
import { suspend, trigger } from './defs/cronjobs'
import { decode, describe, edit, graph, yaml } from './defs/view'

export type { ActionDef, ActionId } from './types'

/**
 * Per-kind actions (user-specs §7), in menu order. Each lives in its own module (`defs/`). Key `s`
 * is Shell on pods and Scale on scalable kinds, `u` cordon on Nodes and suspend on CronJobs: no
 * kind has both (keys.test.ts checks every kind of the capability contract).
 */
export const ACTIONS: ActionDef[] = [
  yaml,
  decode,
  describe,
  edit,
  logs,
  shell,
  shellChoose,
  debug,
  scale,
  restart,
  rollback,
  portForward,
  cordon,
  drain,
  trigger,
  suspend,
  openUrl,
  del,
  graph,
  copyName,
  copyRef,
]

/** Whether an action applies to a kind in a Context. */
export function applies(a: ActionDef, t: KindInContext | undefined): boolean {
  return !!t && (a.needs === undefined || can(t, a.needs))
}

/** The actions that apply to a kind; with `readOnly`, without the mutating ones (menus, hints). */
export function actionsFor(t: KindInContext | undefined, readOnly: boolean): ActionDef[] {
  if (!t) return []
  return ACTIONS.filter((a) => applies(a, t) && !(readOnly && a.mutating))
}

/** Bulk actions: those that run on every marked row. The others (y, e, d, g, Shell) use the cursor row. */
export const BULK_ACTION_IDS: ReadonlySet<ActionId> = new Set(ACTIONS.filter((a) => a.bulk).map((a) => a.id))

/** Bulk actions offered for a Selection: an action is offered when it applies to at least one marked row. */
export function bulkActionsFor(targets: KindInContext[], readOnly: boolean): ActionDef[] {
  return ACTIONS.filter((a) => a.bulk && !(readOnly && a.mutating) && targets.some((t) => applies(a, t)))
}

function kindOf(s: Summary): KindInContext {
  return { context: s.ref?.context ?? '', kind: toKindId(s.ref?.kind ?? { group: '', version: '', kind: '' }) }
}

/**
 * The key bindings of the actions on a Pane's cursor row and, when rows are marked, on its
 * Selection (user-specs §7.6). Only actions that apply are bound. A mutating action in a read-only
 * Context stays bound but hidden: its key shows the read-only toast (US-12.3). With a Selection,
 * bulk actions take their keys, and the cursor row keeps the single-target ones (y, e, g, Shell…).
 */
export function actionBindings(tab: Tab, t: ActionTargets): BindingSpec[] {
  const { row, marked, bulk, bulkActions } = t
  const bulkKeys = new Set(bulkActions.flatMap((a) => a.keys))
  const single = row ? actionsFor(kindOf(row), false) : []
  const singleDefs = bulk ? single.filter((a) => !a.bulk && !a.keys.some((k) => bulkKeys.has(k))) : single
  return [
    ...singleDefs.map(
      (a): BindingSpec => ({
        keys: a.keys,
        description: bulk ? `${a.label} (cursor row)` : a.label,
        group: 'Actions',
        hidden: t.rowReadOnly && a.mutating,
        handler: () => {
          if (row) runAction(a.id, tab, row)
        },
      }),
    ),
    ...bulkActions.map(
      (a): BindingSpec => ({
        keys: a.keys,
        description: `${a.label} (${marked.length} selected)`,
        group: 'Selection',
        hidden: t.markedReadOnly && a.mutating,
        handler: () => runBulkAction(a.id, tab, marked),
      }),
    ),
  ]
}

/**
 * Runs an action on a resource of a Tab. `summary` gives access to details (containers, replicas).
 * An action that doesn't apply to the resource's kind is refused (false), whoever asks.
 */
export function runAction(id: ActionId, tab: Tab, summary: Summary): boolean {
  const target = selFromSummary(summary)
  const def = ACTIONS.find((a) => a.id === id)
  if (!def || !applies(def, target)) return false
  if (def.mutating && !ensureWritable(target.context)) return true
  def.run({ tab, summary, target })
  return true
}

/**
 * Runs a bulk action on the marked rows of a Pane. The rows may come from several Contexts (a
 * fleet Tab): each request goes to its row's Context, and a mutation skips the rows of read-only
 * Contexts.
 */
export function runBulkAction(id: ActionId, tab: Tab, marked: Summary[]) {
  const def = ACTIONS.find((a) => a.id === id)
  if (!def?.bulk) return
  let items = marked
  if (def.mutating) {
    const { writable, readOnly } = writableTargets(marked.map(selFromSummary))
    if (!writable.length) return
    if (readOnly.length) {
      const ro = new Set(readOnly.map((t) => t.context))
      items = marked.filter((s) => !ro.has(s.ref?.context ?? ''))
      toast(`Skipped ${plural(readOnly.length, 'resource')} in read-only Contexts`, { description: [...ro].join(', ') })
    }
  }
  def.bulk({ tab, items, sels: items.map(selFromSummary) })
}
