import type { RolloutRevision } from '@/gen/ketui/v1/services_pb'
import { api } from '@/api/client'
import { Capability } from '@/store/capabilities'
import { ui } from '@/store/ui'
import { label } from '../helpers'
import { mutation } from '../mutation'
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

export const rollbackTo = (revision: bigint) =>
  mutation({
    verb: 'Roll back',
    done: 'Rolled back',
    send: (ref, confirmName) => api().resources.rollback({ ref, revision, confirmName }),
    outcome: (res, t) =>
      res.skipped
        ? { title: `${label(t)} already runs revision ${res.revision}`, description: 'Nothing to roll back.', unchanged: true }
        : { title: `Rolling ${label(t)} back to revision ${res.revision}`, description: 'Progress shows in the row status.' },
  })
