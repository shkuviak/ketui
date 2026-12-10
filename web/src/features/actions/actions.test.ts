import { beforeEach, describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { makeRef, type KindId } from '@/lib/k8s'
import { newTabState } from '@/store/tabs'
import { useUi } from '@/store/ui'
import { listKinds } from '@/api/mock/kinds'
import { create as createKind } from '@bufbuild/protobuf'
import { Capability, KindSchema } from '@/gen/ketui/v1/types_pb'
import { useCluster } from '@/store/cluster'
import { ACTIONS, actionBindings, actionsFor, applies, runAction } from './actions'
import { actionTargets } from './targets'

const WRITABLE = () => ({ protected: false, readOnly: false })
const READ_ONLY = () => ({ protected: true, readOnly: true })

const K = (group: string, kind: string, version = 'v1'): KindId => ({ group, version, kind })
const KINDS: KindId[] = [
  K('', 'Pod'),
  K('apps', 'Deployment'),
  K('apps', 'StatefulSet'),
  K('apps', 'DaemonSet'),
  K('apps', 'ReplicaSet'),
  K('batch', 'Job'),
  K('batch', 'CronJob'),
  K('', 'Node'),
  K('', 'Secret'),
  K('', 'ConfigMap'),
  K('', 'Service'),
  K('', 'PersistentVolumeClaim'),
  K('cert-manager.io', 'Certificate'),
  K('networking.k8s.io', 'Ingress'),
  K('gateway.networking.k8s.io', 'HTTPRoute'),
]

function summary(kind: KindId, name = 'x'): Summary {
  return create(SummarySchema, { ref: makeRef('staging', kind, kind.kind === 'Node' ? '' : 'payments', name, `u-${name}`) })
}

const tab = newTabState('staging', ['payments'])

// The Backend's kinds (mock fixtures) carry each kind's capabilities.
const at = (kind: KindId) => ({ context: 'staging', kind })
beforeEach(() => {
  useUi.setState({ dialog: null, overlay: null })
  useCluster.setState({ kinds: { staging: listKinds() } })
})

describe('which actions apply', () => {
  it('never binds two actions to one key for the same kind (`s` shell/scale, `u` cordon/suspend)', () => {
    for (const k of KINDS) {
      const keys = actionsFor(at(k), false).flatMap((a) => a.keys)
      expect(new Set(keys).size, `${k.kind}: ${keys.join(' ')}`).toBe(keys.length)
    }
  })

  it('offers Shell on a Pod and Scale on a Deployment under the same key', () => {
    const on = (k: KindId) => actionsFor(at(k), false).find((a) => a.keys.includes('s'))?.id
    expect(on(K('', 'Pod'))).toBe('shell')
    expect(on(K('apps', 'Deployment'))).toBe('scale')
  })

  it('does not offer Drain, Scale or Suspend on a Pod', () => {
    const ids = actionsFor(at(K('', 'Pod')), false).map((a) => a.id)
    expect(ids).not.toContain('drain')
    expect(ids).not.toContain('scale')
    expect(ids).not.toContain('suspend')
  })

  it('follows the capabilities the Backend sends: a custom resource with a scale subresource scales', () => {
    const rollout = K('argoproj.io', 'Rollout', 'v1alpha1')
    const kind = createKind(KindSchema, { ...rollout, resource: 'rollouts', namespaced: true, capabilities: [Capability.SCALE] })
    expect(actionsFor(at(rollout), false).map((a) => a.id)).not.toContain('scale')
    useCluster.setState({ kinds: { staging: [...listKinds(), kind] } })
    expect(actionsFor(at(rollout), false).map((a) => a.id)).toContain('scale')
    expect(actionsFor({ context: 'other', kind: rollout }, false).map((a) => a.id)).not.toContain('scale')
  })

  it('leaves mutating actions out of menus in a read-only Context', () => {
    expect(actionsFor(at(K('apps', 'Deployment')), true).every((a) => !a.mutating)).toBe(true)
  })
})

describe('runAction', () => {
  it('refuses an action that does not apply to the kind (Drain on a Pod opens nothing)', () => {
    expect(runAction('drain', tab, summary(K('', 'Pod')))).toBe(false)
    expect(runAction('scale', tab, summary(K('', 'Pod')))).toBe(false)
    expect(useUi.getState().dialog).toBeNull()
  })

  it('runs one that applies', () => {
    expect(runAction('drain', tab, summary(K('', 'Node'), 'n1'))).toBe(true)
    expect(useUi.getState().dialog).toMatchObject({ type: 'drain' })
  })
})

describe('actionBindings', () => {
  it('binds the actions of the cursor row; mutating ones stay bound but hidden when read-only', () => {
    const b = actionBindings(tab, actionTargets(summary(K('apps', 'Deployment')), [], READ_ONLY))
    const scale = b.find((x) => x.keys.includes('s'))!
    expect(scale.description).toBe('Scale')
    expect(scale.hidden).toBe(true)
    expect(b.find((x) => x.keys.includes('y'))?.hidden).toBe(false)
    expect(b.some((x) => x.keys.includes('D'))).toBe(false)
  })

  it('with marked rows, bulk actions take their keys and the cursor row keeps the others', () => {
    const marked = [summary(K('apps', 'Deployment'), 'a'), summary(K('apps', 'Deployment'), 'b')]
    const b = actionBindings(tab, actionTargets(marked[0], marked, WRITABLE))
    const del = b.filter((x) => x.keys.includes('ctrl+d'))
    expect(del).toHaveLength(1)
    expect(del[0].description).toBe('Delete (2 selected)')
    expect(b.find((x) => x.keys.includes('y'))?.description).toBe('View YAML (cursor row)')
  })

  it('binds nothing without a row', () => {
    expect(actionBindings(tab, actionTargets(undefined, [], WRITABLE))).toEqual([])
  })

  it('every action applies to at least one kind', () => {
    for (const a of ACTIONS) expect(KINDS.some((k) => applies(a, at(k))), a.id).toBe(true)
  })
})
