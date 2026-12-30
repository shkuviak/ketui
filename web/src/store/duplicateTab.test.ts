import { beforeEach, describe, expect, it } from 'vitest'
import { newTabState, tabActions, useTabs } from './tabs'

const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
const state = () => useTabs.getState()

beforeEach(() => tabActions.hydrate([newTabState('staging', ['payments'], DEPLOY), newTabState('prod-eu', [])], null))

describe('duplicate a Tab', () => {
  it('opens the same view right after the original, and shows it', () => {
    const [src, next] = state().tabs
    tabActions.setContexts(src.id, ['staging', 'prod-eu'], ['payments', 'checkout'])
    tabActions.setFilter(src.id, 'primary', 'api')
    tabActions.setPreset(src.id, 'apps/Deployment', 'debug')
    tabActions.duplicate(src.id)

    const copy = state().tabs[1]
    expect(state().tabs.map((t) => t.id)).toEqual([src.id, copy.id, next.id])
    expect(state().activeId).toBe(copy.id)
    expect(copy.id).not.toBe(src.id)
    expect(copy).toMatchObject({
      context: 'staging',
      fleet: ['staging', 'prod-eu'],
      namespaces: ['payments', 'checkout'],
      primary: { kind: DEPLOY, filter: 'api' },
      presets: { 'apps/Deployment': 'debug' },
    })
  })

  it('starts without the name, the back history and the dock', () => {
    const { id } = state().tabs[0]
    tabActions.rename(id, 'mine')
    tabActions.setNamespaces(id, ['checkout'])
    const target = { context: 'staging', uid: 'u1', name: 'api', namespace: 'checkout', kind: DEPLOY }
    tabActions.openDock(id, { type: 'yaml', target, opts: {} })
    tabActions.duplicate(id)

    const copy = state().tabs[1]
    expect(copy.name).toBeUndefined()
    expect(copy.history).toEqual([])
    expect(copy.dock.panes).toEqual([])
    expect(state().tabs[0].dock.panes).toHaveLength(1)
  })

  it('leaves the original alone when the copy changes', () => {
    const { id } = state().tabs[0]
    tabActions.setFilter(id, 'primary', 'api')
    tabActions.duplicate(id)
    tabActions.setFilter(state().tabs[1].id, 'primary', 'worker')
    expect(state().tabs[0].primary.filter).toBe('api')
  })
})
