import { toast } from 'sonner'
import type { RolloutRevision } from '@/gen/ketui/v1/services_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { Capability } from '@/store/capabilities'
import type { SelRef } from '@/store/tabs'
import { ui } from '@/store/ui'
import { refFromSel } from '../navigate'
import { label } from '../helpers'
import type { ActionDef } from '../types'

/** Rollout history and undo (`kubectl rollout history` / `undo`): Deployments, StatefulSets, DaemonSets. */
export const rollback: ActionDef = {
  id: 'rollback',
  keys: ['R'],
  label: 'Rollout history / roll back',
  // Viewing the history is read-only, so it opens in a read-only Context too; the dialog disables
  // rolling back there (and the Backend refuses it anyway).
  mutating: false,
  needs: Capability.ROLLBACK,
  run: ({ tab, target }) => ui.dialog({ type: 'rollout', tabId: tab.id, target }),
}

/** The revision a rollback picks first: the newest one before the current (`rollout undo`). */
export function previousIndex(revs: RolloutRevision[]): number {
  const cur = revs.findIndex((r) => r.current)
  return cur >= 0 && cur + 1 < revs.length ? cur + 1 : -1
}

/** Rolls one workload back to a revision, once confirmed (RolloutDialog). */
export async function doRollback(target: SelRef, revision: bigint, confirmName: string) {
  try {
    const res = await api().resources.rollback({ ref: refFromSel(target), revision, confirmName })
    if (res.skipped) toast(`${label(target)} already runs revision ${res.revision}`, { description: 'Nothing to roll back.' })
    else toast.success(`Rolling ${label(target)} back to revision ${res.revision}`, { description: 'Progress shows in the row status.' })
    return true
  } catch (e) {
    toast.error(`Roll back ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}
