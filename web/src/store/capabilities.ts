import { Capability, type Kind } from '@/gen/ketui/v1/types_pb'
import type { KindId } from '@/lib/k8s'
import { knownKinds, useCluster } from './cluster'

export { Capability }

/** A kind in a Context: what a capability is asked about. */
export interface KindInContext {
  context: string
  kind: KindId
}

const NONE: ReadonlySet<Capability> = new Set()
const cache = new WeakMap<Kind, ReadonlySet<Capability>>()

/**
 * What KETUI can do with objects of a kind in a Context (scale, logs, port-forward…). The Backend
 * decides it from discovery and sends it with the Context's kinds (`Kind.capabilities`); nothing
 * in the Frontend matches kind names for it. Until the Context's kinds are loaded, only the built-in
 * kinds have capabilities. Loading is the Tab's job (TabView loads every member's kinds): this runs during
 * render, where starting requests would retry a failing load on every re-render.
 */
export function capabilitiesOf(t: KindInContext | undefined): ReadonlySet<Capability> {
  if (!t) return NONE
  const kinds = knownKinds(useCluster.getState(), t.context)
  if (!kinds) return NONE
  const k = kinds.find((x) => x.kind === t.kind.kind && x.group === t.kind.group)
  if (!k) return NONE
  let set = cache.get(k)
  if (!set) {
    set = new Set(k.capabilities)
    cache.set(k, set)
  }
  return set
}

export function can(t: KindInContext | undefined, c: Capability): boolean {
  return capabilitiesOf(t).has(c)
}
