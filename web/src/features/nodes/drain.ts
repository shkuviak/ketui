import { api } from '@/api/client'
import { refFromSel } from '@/features/actions/navigate'
import { bulkConfirmName, protectionOf } from '@/features/actions/protection'
import { reportRuns, showInDock, type RunMeta } from '@/features/commands/run'
import { limiter, startStreamRun } from '@/store/commands'
import type { SelRef } from '@/store/tabs'

// Node drain (user-specs US-7.9): the Backend streams progress like a custom command, so the
// output shows in the same dock pane, with the same toasts.

export const DRAIN: RunMeta = { id: 'native:drain', label: 'Drain' }

export interface DrainOptions {
  deleteEmptydirData: boolean
  force: boolean
  /** Seconds; 0 = each pod's own grace period. */
  gracePeriodSeconds: number
  /** Seconds; 0 = the Backend's default (5 min). */
  timeoutSeconds: number
}

export const DEFAULT_DRAIN: DrainOptions = { deleteEmptydirData: false, force: false, gracePeriodSeconds: 0, timeoutSeconds: 300 }

/**
 * Drains the Nodes one after the other (never two at once: each drain moves pods onto the
 * remaining Nodes). `confirmNames` holds the typed name for a single Node in a Protected Context;
 * with several, each request carries its own name (the batch was confirmed with a phrase).
 */
export function executeDrain(tabId: string, context: string, targets: SelRef[], opts: DrainOptions, confirmNames: string[] = []) {
  const p = protectionOf(context)
  const acquire = targets.length > 1 ? limiter(1) : undefined
  const runs = targets.map((t, i) => ({
    t,
    run: startStreamRun(
      context,
      t,
      { commandId: DRAIN.id, label: DRAIN.label },
      (signal) => api().nodes.drain({ ref: refFromSel(context, t), confirmName: confirmNames[i] ?? bulkConfirmName(p, t.name), ...opts }, { signal }),
      { inDock: true, acquire },
    ),
  }))
  showInDock(tabId, DRAIN, targets, runs.map((r) => r.run.id))
  void reportRuns(DRAIN, runs)
}
