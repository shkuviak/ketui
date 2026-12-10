import { api } from '@/api/client'
import type { SelRef } from '@/store/tabs'
import type { BulkMutation, BulkTarget } from '@/store/ui'
import { runBulk, type BulkItemState, type BulkResult } from './bulk'
import { showBulkToast } from './bulkToast'
import { refFromSel } from './navigate'
import { bulkConfirmName } from './protection'
import { plural } from './helpers'

const DONE: Record<BulkMutation, string> = { delete: 'Deleted', restart: 'Restarted', scale: 'Scaled', cordon: 'Cordoned', uncordon: 'Uncordoned' }

/**
 * Executes a confirmed bulk mutation (BulkDialog), ≤ 4 requests at a time, each in its target's
 * Context. A target in a Protected Context carries its own name as `confirm_name` (the user
 * confirmed the whole batch with the `delete 5` phrase). Partial failures never abort the rest; a
 * summary toast follows.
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
  return results
}
