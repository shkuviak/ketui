import { describe, expect, it } from 'vitest'
import { newTabState } from './tabs'
import { parseState, serializeState } from './persist'

describe('ui_state_json v1', () => {
  it('round-trips the persisted part of Tabs', () => {
    const a = newTabState('prod-eu', ['payments'], { group: 'apps', version: 'v1', kind: 'Deployment' })
    a.name = 'payments prod'
    a.primary.filter = 'api'
    a.splitters = { 'apps/Deployment': [0.6, 0.4] }
    a.overrides = { '0': { namespaces: ['payments', 'shared'] } }
    a.history.push({ kind: a.primary.kind, filter: '' }) // runtime only
    const b = newTabState('staging', [])
    const json = serializeState([a, b], b.id, 'dark')
    const raw = JSON.parse(json)
    expect(raw.v).toBe(1)
    expect(raw.activeTab).toBe(b.id)
    expect(raw.tabs[0]).not.toHaveProperty('history')

    const parsed = parseState(json)!
    expect(parsed.activeId).toBe(b.id)
    expect(parsed.theme).toBe('dark')
    expect(parsed.tabs).toHaveLength(2)
    expect(parsed.tabs[0]).toMatchObject({
      id: a.id,
      name: 'payments prod',
      context: 'prod-eu',
      namespaces: ['payments'],
      primary: { kind: { group: 'apps', kind: 'Deployment' }, filter: 'api' },
      splitters: { 'apps/Deployment': [0.6, 0.4] },
      overrides: { '0': { namespaces: ['payments', 'shared'] } },
      history: [],
    })
    expect(parsed.tabs[1].namespaces).toEqual([])
  })

  it('rejects empty, corrupt or unknown versions', () => {
    expect(parseState('')).toBeNull()
    expect(parseState('{nope')).toBeNull()
    expect(parseState('{"v":2,"tabs":[]}')).toBeNull()
  })

  it('skips malformed tabs', () => {
    const p = parseState(JSON.stringify({ v: 1, activeTab: 'x', tabs: [{ id: 'x' }, { id: 'y', context: 'c', namespaces: [], primary: { kind: { group: '', kind: 'Pod' } } }] }))
    expect(p?.tabs.map((t) => t.id)).toEqual(['y'])
  })
})
