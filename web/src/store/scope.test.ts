import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { KindSchema } from '@/gen/ketui/v1/types_pb'
import { fleetOf, scopeKinds, scopeNamespaces, scopeOf } from './scope'

const kind = (group: string, k: string) => create(KindSchema, { group, version: 'v1', kind: k })

describe('Tab scope', () => {
  it('a one-Context Tab and a fleet Tab answer the same questions', () => {
    const one = scopeOf({ context: 'staging' })
    expect(one).toMatchObject({ contexts: ['staging'], home: 'staging', fleet: false, label: 'staging', title: undefined, key: 'staging' })
    const fleet = scopeOf({ context: 'prod-eu', fleet: ['prod-eu', 'prod-us', 'prod-ap'] })
    expect(fleet).toMatchObject({ home: 'prod-eu', fleet: true, label: 'prod-eu +2', title: 'Fleet: prod-eu, prod-us, prod-ap', key: 'prod-eu\nprod-us\nprod-ap' })
  })

  it('normalises fleet members: unique, non-empty, one Context is no fleet', () => {
    expect(fleetOf(['a', 'b', 'a', ''])).toEqual(['a', 'b'])
    expect(fleetOf(['a', 'a'])).toBeUndefined()
  })

  it('offers every member’s kinds once, the home Context’s first', () => {
    const scope = scopeOf({ context: 'eu', fleet: ['eu', 'us'] })
    const kinds = scopeKinds(scope, { eu: [kind('', 'Pod'), kind('apps', 'Deployment')], us: [kind('apps', 'Deployment'), kind('argoproj.io', 'Rollout')] })
    expect(kinds.map((k) => k.kind)).toEqual(['Pod', 'Deployment', 'Rollout'])
    expect(scopeKinds(scopeOf({ context: 'eu' }), { us: [kind('', 'Pod')] })).toEqual([])
  })

  it('offers every member’s namespaces, sorted; unknown until one member’s are loaded', () => {
    const scope = scopeOf({ context: 'eu', fleet: ['eu', 'us'] })
    expect(scopeNamespaces(scope, {})).toBeUndefined()
    expect(scopeNamespaces(scope, { us: ['payments', 'checkout'], eu: ['payments', 'auth'] })).toEqual(['auth', 'checkout', 'payments'])
  })
})
