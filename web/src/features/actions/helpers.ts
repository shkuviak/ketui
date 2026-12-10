import type { Summary } from '@/gen/ketui/v1/types_pb'
import { can, type Capability } from '@/store/capabilities'
import { tabActions, type NewDockPane, type SelRef, type Tab } from '@/store/tabs'
import type { BulkTargets } from './types'

export function openDock(tab: Tab, pane: NewDockPane) {
  tabActions.openDock(tab.id, pane)
}

/** `deployment/api`, for toasts. */
export function label(t: SelRef) {
  return `${t.kind.kind.toLowerCase()}/${t.name}`
}

export function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** Splits a Selection by a capability: the rows that have it, and the others (skipped). */
export function splitBy(b: BulkTargets, cap: Capability): { yes: Summary[]; no: SelRef[] } {
  const yes: Summary[] = []
  const no: SelRef[] = []
  b.items.forEach((s, i) => (can(b.sels[i], cap) ? yes.push(s) : no.push(b.sels[i])))
  return { yes, no }
}

/** The containers of a Pod row (not the init ones). */
export function containersOf(s: Summary): string[] {
  return s.detail.case === 'pod' ? s.detail.value.containers.filter((c) => !c.init).map((c) => c.name) : []
}
