import { beforeEach, describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { ContextInfoSchema } from '@/gen/ketui/v1/services_pb'
import { listKinds } from '@/api/mock/kinds'
import { makeRef, type KindId } from '@/lib/k8s'
import { useCluster } from '@/store/cluster'
import { newTabState, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import { runBulkAction } from './actions'
import { actionTargets } from './targets'
import { protectionOf } from './protection'

const DEPLOY: KindId = { group: 'apps', version: 'v1', kind: 'Deployment' }
const POD: KindId = { group: '', version: 'v1', kind: 'Pod' }

function row(context: string, kind: KindId, name: string, desired = 2): Summary {
  return create(SummarySchema, {
    ref: makeRef(context, kind, 'payments', name, `${context}-${name}`),
    detail: kind === DEPLOY ? { case: 'workload', value: { desired } } : { case: undefined },
  })
}

const tab = newTabState('staging', ['payments'])

beforeEach(() => {
  useUi.setState({ dialog: null, overlay: null })
  useCluster.setState({
    contexts: [create(ContextInfoSchema, { name: 'staging' }), create(ContextInfoSchema, { name: 'prod-us', protected: true, readOnly: true })],
    kinds: { staging: listKinds(), 'prod-us': listKinds() },
  })
})

describe('action targets', () => {
  it('the cursor row alone, or the Selection when rows are marked', () => {
    const a = row('staging', DEPLOY, 'a')
    expect(actionTargets(a, [], protectionOf).targets.map((t) => t.name)).toEqual(['a'])
    const t = actionTargets(a, [row('staging', DEPLOY, 'b'), row('staging', POD, 'p')], protectionOf)
    expect(t.bulk).toBe(true)
    expect(t.targets.map((x) => x.name)).toEqual(['b', 'p'])
    // Scale is offered: it applies to at least one marked row.
    expect(t.bulkActions.map((x) => x.id)).toContain('scale')
  })

  it('a fleet Selection takes each row Context’s protection: read-only only when all are', () => {
    const mixed = actionTargets(row('prod-us', DEPLOY, 'a'), [row('staging', DEPLOY, 'a'), row('prod-us', DEPLOY, 'a')], protectionOf)
    expect(mixed.rowReadOnly).toBe(true)
    expect(mixed.markedReadOnly).toBe(false)
    const ro = actionTargets(undefined, [row('prod-us', DEPLOY, 'a')], protectionOf)
    expect(ro.markedReadOnly).toBe(true)
  })
})

describe('bulk actions', () => {
  it('scale on 3 Deployments and a Pod: the dialog lists the 3 with their replicas, the Pod is skipped', () => {
    const marked = [row('staging', DEPLOY, 'a', 1), row('staging', DEPLOY, 'b', 2), row('staging', POD, 'p'), row('staging', DEPLOY, 'c', 3)]
    runBulkAction('scale', tab, marked)
    const d = useUi.getState().dialog
    expect(d?.type).toBe('bulk')
    if (d?.type !== 'bulk') return
    expect(d.action).toBe('scale')
    expect(d.targets.map((t) => [t.sel.name, t.replicas])).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ])
    expect(d.skipped.map((s) => s.name)).toEqual(['p'])
  })

  it('a mutation leaves out the rows of read-only Contexts', () => {
    runBulkAction('delete', tab, [row('staging', DEPLOY, 'a'), row('prod-us', DEPLOY, 'b')])
    const d = useUi.getState().dialog
    expect(d?.type === 'bulk' && d.targets.map((t) => t.sel.context)).toEqual(['staging'])
  })

  it('cordon on Nodes that are all cordoned uncordons them', () => {
    const NODE: KindId = { group: '', version: 'v1', kind: 'Node' }
    const node = (name: string) => create(SummarySchema, { ref: makeRef('staging', NODE, '', name, name), detail: { case: 'node', value: { unschedulable: true } } })
    runBulkAction('cordon', tab, [node('n1'), node('n2')])
    const d = useUi.getState().dialog
    expect(d?.type === 'bulk' && d.action).toBe('uncordon')
  })

  it('logs on a fleet Selection: one Logs Pane per Context (a log stream reads one cluster)', () => {
    useTabs.setState({ tabs: [tab] })
    runBulkAction('logs', tab, [row('staging', POD, 'a'), row('prod-us', POD, 'b'), row('staging', POD, 'c')])
    const panes = useTabs.getState().tabs[0].dock.panes.filter((p) => p.type === 'logs')
    expect(panes.map((p) => [p.target.context, p.target.name, (p.opts as { refs?: { name: string }[] }).refs?.map((r) => r.name)])).toEqual([
      ['staging', 'a', ['c']],
      ['prod-us', 'b', undefined],
    ])
  })
})
