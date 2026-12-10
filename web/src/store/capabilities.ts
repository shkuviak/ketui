import { Capability, type Kind } from '@/gen/ketui/v1/types_pb'
import type { KindId } from '@/lib/k8s'
import { loadKinds, useCluster } from './cluster'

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
 * in the Frontend matches kind names for it. Until the Context's kinds are loaded, a kind has no
 * capability, and the load is started.
 */
export function capabilitiesOf(t: KindInContext | undefined): ReadonlySet<Capability> {
  if (!t) return NONE
  const kinds = useCluster.getState().kinds[t.context]
  if (!kinds) {
    if (t.context) void loadKinds(t.context)
    return NONE
  }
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
