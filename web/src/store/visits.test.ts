import { afterEach, describe, expect, it } from 'vitest'
import { newTabState, tabActions, useTabs, type Tab } from './tabs'
import { openVisit, recordVisit, searchVisits, startVisitRecorder, useVisits, visitActions, type Visit } from './visits'
import { parseState, serializeState } from './persist'

const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
const POD = { group: '', version: 'v1', kind: 'Pod' }
const SVC = { group: '', version: 'v1', kind: 'Service' }
const sel = (name: string, kind = POD, namespace = 'payments') => ({ context: 'staging', uid: 'u-' + name, name, namespace, kind })
const tab = (): Tab => useTabs.getState().tabs.find((t) => t.id === useTabs.getState().activeId)!
const visit = (p: Partial<Visit>): Visit => ({ context: 'staging', kind: POD, namespaces: ['payments'], at: 1, ...p })

let stop: (() => void) | undefined
afterEach(() => {
  stop?.()
  stop = undefined
  visitActions.clear()
})

describe('page history (US-5.9)', () => {
  it('moves a revisited page to the top and keeps its latest filter and row', () => {
    let l: Visit[] = []
    l = recordVisit(l, visit({ kind: DEPLOY, at: 1 }))
    l = recordVisit(l, visit({ kind: POD, at: 2 }))
    l = recordVisit(l, visit({ kind: POD, filter: 'api', selected: sel('api-1'), at: 3 }))
    expect(l).toHaveLength(2)
    expect(l[0]).toMatchObject({ filter: 'api', selected: { name: 'api-1' }, at: 2 })
    l = recordVisit(l, visit({ kind: DEPLOY, filter: 'web', at: 4 }))
    expect(l.map((v) => v.kind.kind)).toEqual(['Deployment', 'Pod'])
    expect(l[0].filter).toBe('web')
    // Another Namespace Scope or Context is another page.
    l = recordVisit(l, visit({ kind: POD, namespaces: [], at: 5 }))
    l = recordVisit(l, visit({ kind: POD, context: 'prod', at: 6 }))
    expect(l).toHaveLength(4)
    // Unchanged: same array.
    expect(recordVisit(l, { ...l[0] })).toBe(l)
  })

  it('records the active Tab as the user navigates', () => {
    tabActions.hydrate([], null)
    tabActions.add(newTabState('staging', ['payments'], DEPLOY))
    stop = startVisitRecorder()
    tabActions.setFilter(tab().id, 'primary', 'api')
    tabActions.setPrimaryKind(tab().id, POD, { pushHistory: true })
    tabActions.select(tab().id, 'primary', sel('api-7f9c-x2'))
    tabActions.setPrimaryKind(tab().id, SVC, { pushHistory: true })
    const v = useVisits.getState().visits
    expect(v.map((x) => x.kind.kind)).toEqual(['Service', 'Pod', 'Deployment'])
    expect(v[1].selected?.name).toBe('api-7f9c-x2')
    expect(v[2].filter).toBe('api')
  })

  it('searches every word across page, namespaces, filter, row and context', () => {
    const l = [
      visit({ kind: SVC, namespaces: [] }),
      visit({ kind: POD, filter: 'crash', selected: sel('api-7f9c') }),
      visit({ kind: DEPLOY, context: 'prod-eu', namespaces: ['payments'] }),
    ]
    expect(searchVisits(l, '')).toBe(l)
    expect(searchVisits(l, 'crash').map((v) => v.kind.kind)).toEqual(['Pod'])
    expect(searchVisits(l, 'deploy prod').map((v) => v.kind.kind)).toEqual(['Deployment'])
    expect(searchVisits(l, 'pods api-7f').map((v) => v.kind.kind)).toEqual(['Pod'])
    expect(searchVisits(l, 'zzz')).toEqual([])
  })

  it('reopens a page with its filter and row, in place or in a new Tab', () => {
    tabActions.hydrate([], null)
    tabActions.add(newTabState('staging', ['payments'], DEPLOY))
    const id = tab().id
    openVisit(id, visit({ kind: POD, namespaces: ['shop'], filter: 'web', selected: sel('web-1', POD, 'shop') }))
    expect(tab()).toMatchObject({ id, namespaces: ['shop'], primary: { kind: POD, filter: 'web' }, selection: { primary: { name: 'web-1' } } })
    expect(tab().history.at(-1)?.kind.kind).toBe('Deployment')
    tabActions.back(id)
    expect(tab().primary.kind.kind).toBe('Deployment')

    // Another Context opens a new Tab; the current one is left alone.
    openVisit(id, visit({ kind: SVC, context: 'prod-eu' }))
    expect(useTabs.getState().tabs).toHaveLength(2)
    expect(tab()).toMatchObject({ context: 'prod-eu', primary: { kind: SVC } })
    openVisit(tab().id, visit({ kind: POD, context: 'prod-eu' }), { newTab: true })
    expect(useTabs.getState().tabs).toHaveLength(3)
  })

  it('is saved with the UI state and survives bad input', () => {
    const v = [visit({ kind: POD, filter: 'api', selected: sel('api-1'), at: 42 }), visit({ kind: DEPLOY, namespaces: [] })]
    const parsed = parseState(serializeState([newTabState('staging', [])], null, 'dark', v))!
    expect(parsed.visits).toEqual(v)
    const json = JSON.stringify({ v: 2, activeTab: '', tabs: [], visits: [{ context: 1 }, { context: 'x', kind: POD, namespaces: ['a', 3], selected: { name: 'n' } }, 'nope'] })
    expect(parseState(json)!.visits).toEqual([{ context: 'x', kind: POD, namespaces: ['a'], at: 0 }])
    expect(JSON.parse(serializeState([], null, 'dark'))).not.toHaveProperty('visits')
  })
})
