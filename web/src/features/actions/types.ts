import type { Summary } from '@/gen/ketui/v1/types_pb'
import type { Capability } from '@/store/capabilities'
import type { SelRef, Tab } from '@/store/tabs'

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
  | 'rollback'
  | 'port-forward'
  | 'cordon'
  | 'drain'
  | 'trigger'
  | 'suspend'
  | 'delete'
  | 'graph'
  | 'copy-name'
  | 'copy-ref'
  | 'open-url'

/** One resource an action runs on: the cursor row. */
export interface ActionTarget {
  tab: Tab
  /** The row: details such as containers, replicas, a Node's state. */
  summary: Summary
  target: SelRef
}

/** The marked rows a bulk action runs on (read-only Contexts already left out for a mutation). */
export interface BulkTargets {
  tab: Tab
  items: Summary[]
  sels: SelRef[]
}

/**
 * A built-in action on resources (user-specs §7): one module per action (`defs/`) owns where it
 * applies, what it does on one resource and, for bulk actions, on a Selection.
 */
export interface ActionDef {
  id: ActionId
  keys: string[]
  label: string
  /** Mutating actions are hidden in read-only Contexts (US-12.3). */
  mutating: boolean
  /** The capability a kind needs for the action (`Kind.capabilities`, from the Backend); none: every kind. */
  needs?: Capability
  /** Runs on one resource. Protection (read-only) is checked before. */
  run: (t: ActionTarget) => void
  /** Runs on a Selection; absent: the action is single-target and uses the cursor row. */
  bulk?: (b: BulkTargets) => void
}
