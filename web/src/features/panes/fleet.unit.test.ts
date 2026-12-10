import { describe, expect, it } from 'vitest'
import { scopeOf, fleetOf } from '@/store/scope'
import { create } from '@bufbuild/protobuf'
import { ConnectionState, ContextInfoSchema } from '@/gen/ketui/v1/services_pb'
import { SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { summaryKey } from '@/lib/k8s'
import { makeFeedView, mergedStatus, type MemberState, type WatchFeed } from '@/store/feed'
import { initialFeedState, type FeedState, type FeedStatus } from '@/store/feedReducer'
import { parseState, serializeState } from '@/store/persist'
import { newTabState, sameSel } from '@/store/tabs'
import { visitKey } from '@/store/visits'
import { protectionOfTargets, bulkPhrase } from '@/features/actions/protection'
import { tabContextsInfo } from '@/features/tabs/useTabContexts'
import { primaryFeedSpecs } from './primaryFeeds'

const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
const sum = (context: string, name: string): Summary =>
  create(SummarySchema, { ref: { context, name, namespace: 'payments', uid: `u-${name}`, kind: { group: 'apps', version: 'v1', kind: 'Deployment' } } })

function feed(status: FeedStatus, items: Summary[], synced = status === 'synced'): WatchFeed {
  const state: FeedState = { ...initialFeedState(), status, synced, version: items.length }
  for (const s of items) state.items.set(summaryKey(s), s)
  return { state } as WatchFeed
}

describe('fleet model (US-3.5)', () => {
  it('a fleet has two or more distinct Contexts, the first being the Tab’s', () => {
    expect(fleetOf(['a'])).toBeUndefined()
    expect(fleetOf(['a', 'a', ''])).toBeUndefined()
    expect(fleetOf(['b', 'a', 'b'])).toEqual(['b', 'a'])
    const t = newTabState('a', [])
    expect(scopeOf(t).contexts).toEqual(['a'])
    expect(scopeOf({ context: 'a', fleet: ['a', 'b', 'c'] }).label).toBe('a +2')
  })

  it('the same name in two Contexts is two resources', () => {
    const a = { context: 'staging', uid: '', name: 'api', namespace: 'payments', kind: DEPLOY }
    expect(sameSel(a, { ...a })).toBe(true)
    expect(sameSel(a, { ...a, context: 'prod-eu' })).toBe(false)
    expect(summaryKey(sum('staging', 'api'))).not.toBe(summaryKey(sum('prod-eu', 'api')))
  })

  it('the Primary Pane watches its kind once per member, without a version', () => {
    const one = primaryFeedSpecs({ ...newTabState('a', ['payments']), fleet: undefined }, DEPLOY)
    expect(one.map((s) => s.context)).toEqual(['a'])
    expect(one[0].make().selector.value).toMatchObject({ kind: { group: 'apps', version: 'v1', kind: 'Deployment' } })
    const specs = primaryFeedSpecs({ ...newTabState('a', ['payments']), fleet: ['a', 'b'] }, DEPLOY)
    expect(specs.map((s) => s.context)).toEqual(['a', 'b'])
    expect(new Set(specs.map((s) => s.key)).size).toBe(2)
    expect(specs[1].make()).toMatchObject({ context: 'b', namespaces: ['payments'], selector: { case: 'kind', value: { kind: { group: 'apps', version: '', kind: 'Deployment' } } } })
  })
})

describe('merged feed view', () => {
  it('is the union of its members, keyed so names never collide', () => {
    const v = makeFeedView([
      ['staging', feed('synced', [sum('staging', 'api'), sum('staging', 'web')])],
      ['prod-eu', feed('synced', [sum('prod-eu', 'api')])],
    ])
    expect(v.size).toBe(3)
    expect([...v.values()].map((s) => `${s.ref?.context}/${s.ref?.name}`).sort()).toEqual(['prod-eu/api', 'staging/api', 'staging/web'])
    expect(v.get(summaryKey(sum('prod-eu', 'api')))?.ref?.context).toBe('prod-eu')
    expect(v.synced).toBe(true)
    expect(v.members.map((m) => [m.context, m.count])).toEqual([
      ['staging', 2],
      ['prod-eu', 1],
    ])
  })

  it('a failed member doesn’t block or hide the others', () => {
    const v = makeFeedView([
      ['staging', feed('synced', [sum('staging', 'api')])],
      ['prod-eu', feed('forbidden', [])],
    ])
    expect(v.synced).toBe(true)
    expect(v.status).toBe('synced')
    const loading = makeFeedView([
      ['staging', feed('synced', [sum('staging', 'api')])],
      ['prod-eu', feed('syncing', [])],
    ])
    expect(loading.synced).toBe(false)
    expect(loading.status).toBe('syncing')
  })

  it('merged status: the members’ own when they agree', () => {
    const m = (status: FeedStatus): MemberState => ({ context: status, status, message: '', synced: false, count: 0 })
    expect(mergedStatus([m('forbidden'), m('forbidden')])).toBe('forbidden')
    expect(mergedStatus([m('synced'), m('reconnecting')])).toBe('synced')
    expect(mergedStatus([m('connecting'), m('error')])).toBe('syncing')
    expect(mergedStatus([])).toBe('connecting')
  })
})

describe('fleet chrome and protection', () => {
  const contexts = [
    create(ContextInfoSchema, { name: 'staging', state: ConnectionState.READY }),
    create(ContextInfoSchema, { name: 'prod-eu', protected: true, state: ConnectionState.DEGRADED, error: 'dial tcp: timeout' }),
    create(ContextInfoSchema, { name: 'prod-us', protected: true, readOnly: true, state: ConnectionState.READY }),
  ]
  it('Protected when any member is, read-only when all are; banners name the worst members', () => {
    const info = tabContextsInfo({ context: 'staging', fleet: ['staging', 'prod-eu'] }, contexts)
    expect(info).toMatchObject({ label: 'staging +1', protected: true, readOnly: false, state: ConnectionState.DEGRADED })
    expect(info.troubled.map((c) => c.name)).toEqual(['prod-eu'])
    expect(tabContextsInfo({ context: 'prod-us' }, contexts)).toMatchObject({ readOnly: true, troubled: [] })
  })

  it('bulk phrase counts the protected targets when mixed', () => {
    const lookup = (c: string) => ({ protected: c.startsWith('prod'), readOnly: c === 'prod-us' })
    const t = (context: string, name: string) => ({ context, uid: '', name, namespace: 'payments', kind: DEPLOY })
    const p = protectionOfTargets([t('staging', 'a'), t('prod-eu', 'a'), t('prod-eu', 'b')], lookup)
    expect(p).toMatchObject({ protected: true, readOnly: false, protectedCount: 2, contexts: ['staging', 'prod-eu'] })
    expect(bulkPhrase('Delete', 3, p.protectedCount)).toBe('delete 3 (2 protected)')
    expect(bulkPhrase('Delete', 2, 2)).toBe('delete 2')
    expect(protectionOfTargets([t('prod-us', 'a')], lookup).readOnly).toBe(true)
  })
})

describe('fleet persistence', () => {
  it('saves and restores a fleet Tab and its visits', () => {
    const a = newTabState('staging', ['payments'], DEPLOY)
    a.fleet = ['staging', 'prod-eu']
    const visit = { context: 'staging', fleet: ['staging', 'prod-eu'], kind: DEPLOY, namespaces: ['payments'], at: 1 }
    const back = parseState(serializeState([a], a.id, 'dark', [visit]))!
    expect(back.tabs[0].fleet).toEqual(['staging', 'prod-eu'])
    expect(back.visits[0].fleet).toEqual(['staging', 'prod-eu'])
    expect(visitKey(visit)).not.toBe(visitKey({ ...visit, fleet: undefined }))
  })

  it('drops a malformed fleet, and fills a saved selection’s Context from its visit', () => {
    const raw = {
      v: 2,
      activeTab: 't1',
      tabs: [{ id: 't1', context: 'staging', fleet: ['prod-eu', 'staging'], namespaces: [], primary: { kind: DEPLOY } }],
      visits: [{ context: 'prod-eu', kind: DEPLOY, namespaces: [], at: 1, selected: { uid: 'u', name: 'api', namespace: 'payments', kind: DEPLOY } }],
    }
    const back = parseState(JSON.stringify(raw))!
    expect(back.tabs[0].fleet).toBeUndefined()
    expect(back.visits[0].selected?.context).toBe('prod-eu')
  })
})
