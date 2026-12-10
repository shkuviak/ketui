import { create } from '@bufbuild/protobuf'
import { scopeOf } from '@/store/scope'
import { WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import { kindKey, toKindRef, type KindId } from '@/lib/k8s'
import { feedKey, type FeedSpec } from '@/store/feed'
import { type Tab } from '@/store/tabs'

/**
 * The watches of a Tab's Primary Pane: its kind in its Namespace Scope, once per Context. A fleet
 * Tab asks for the kind without a version, so each Context serves its own preferred version (an
 * older cluster may only have `autoscaling/v2beta2`).
 */
export function primaryFeedSpecs(tab: Pick<Tab, 'context' | 'fleet' | 'namespaces' | 'overrides'>, kind: KindId): FeedSpec[] {
  const namespaces = tab.overrides.primary?.namespaces ?? tab.namespaces
  const contexts = scopeOf(tab).contexts
  const asked: KindId = contexts.length > 1 ? { group: kind.group, kind: kind.kind } : kind
  return contexts.map((context) => ({
    context,
    key: feedKey({ context, namespaces, selector: { kind: kindKey(kind) } }),
    make: () => create(WatchRequestSchema, { context, namespaces, selector: { case: 'kind', value: { kind: toKindRef(asked) } } }),
  }))
}
