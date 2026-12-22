import { useMemo } from 'react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { useCluster } from '@/store/cluster'
import type { SelRef } from '@/store/tabs'
import { bulkActionsFor } from './actions'
import { selFromSummary } from './navigate'
import { protectionOfTargets, type Protection } from './protection'
import type { ActionDef } from './types'

/**
 * What a Pane's actions run on (user-specs §7.6): the cursor row and the Selection, each with the
 * protection of its own Contexts (a fleet Tab's rows come from several).
 */
export interface ActionTargets {
  row: Summary | undefined
  marked: Summary[]
  /** Rows are marked: bulk actions run on them; single-target ones keep the cursor row. */
  bulk: boolean
  /** What `.` (custom commands) runs on: the marked rows, else the cursor row. */
  targets: SelRef[]
  /** The cursor row's Context is read-only. */
  rowReadOnly: boolean
  /** Every marked row's Context is read-only. */
  markedReadOnly: boolean
  /** Every target's Context is read-only. */
  targetsReadOnly: boolean
  /** The bulk actions offered for the Selection. */
  bulkActions: ActionDef[]
}

/** `ActionTargets` from the cursor row and the marked rows; `lookup` gives a Context's protection. */
export function actionTargets(row: Summary | undefined, marked: readonly Summary[], lookup: (context: string) => Protection): ActionTargets {
  const bulk = marked.length > 0
  const markedSels = marked.map(selFromSummary)
  const rowSels = row ? [selFromSummary(row)] : []
  const targets = bulk ? markedSels : rowSels
  return {
    row,
    marked: [...marked],
    bulk,
    targets,
    rowReadOnly: protectionOfTargets(rowSels, lookup).readOnly,
    markedReadOnly: protectionOfTargets(markedSels, lookup).readOnly,
    targetsReadOnly: protectionOfTargets(targets, lookup).readOnly,
    bulkActions: bulk ? bulkActionsFor(markedSels, false) : [],
  }
}

const NONE: Summary[] = []

/** `actionTargets`, recomputed when a Context's protection or the kinds' capabilities change. */
export function useActionTargets(row: Summary | undefined, marked: readonly Summary[] = NONE): ActionTargets {
  const contexts = useCluster((s) => s.contexts)
  const kinds = useCluster((s) => s.kinds)
  const builtinKinds = useCluster((s) => s.builtinKinds)
  return useMemo(() => {
    const lookup = (name: string): Protection => {
      const c = contexts.find((x) => x.name === name)
      return { protected: !!c?.protected, readOnly: !!c?.readOnly }
    }
    void [kinds, builtinKinds] // capabilities arrive with the kinds
    return actionTargets(row, marked, lookup)
  }, [row, marked, contexts, kinds, builtinKinds])
}
