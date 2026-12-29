import { describe, expect, it } from 'vitest'
import { newTabState } from './tabs'
import { isNewerState, migrateV1, parseState, serializeState } from './persist'
import { equalTrees, mkPane, mkSplit } from '@/features/layout/tree'

describe('ui_state_json v2', () => {
  it('round-trips the persisted part of Tabs, presets and drafts included', () => {
    const a = newTabState('prod-eu', ['payments'], { group: 'apps', version: 'v1', kind: 'Deployment' })
    a.name = 'payments prod'
    a.primary.filter = 'api'
    a.overrides = { primary: { namespaces: ['payments', 'shared'] } }
    a.presets = { 'apps/Deployment': 'debug' }
    const root = mkSplit('row', [70, 30], [mkPane({ id: 'main', view: 'primary', sort: { column: 'age', desc: true } }), mkPane({ id: 'logs', view: 'logs' })])
    a.drafts = { 'apps/Deployment': { preset: 'debug', root } }
    a.history.push({ kind: a.primary.kind, namespaces: a.namespaces, filter: '' }) // runtime only
    a.selection = { primary: { context: 'staging', uid: 'u', name: 'api', namespace: 'payments', kind: a.primary.kind } } // runtime only
    const b = newTabState('staging', [])
    const json = serializeState([a, b], b.id, 'dark')
    const raw = JSON.parse(json)
    expect(raw.v).toBe(2)
    expect(raw.activeTab).toBe(b.id)
    expect(raw.tabs[0]).not.toHaveProperty('history')
    expect(raw.tabs[0]).not.toHaveProperty('selection')
    expect(raw.tabs[0].drafts['apps/Deployment'].root.split.direction).toBe('SPLIT_DIRECTION_ROW')
    expect(raw.tabs[1]).not.toHaveProperty('drafts')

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
      overrides: { primary: { namespaces: ['payments', 'shared'] } },
      presets: { 'apps/Deployment': 'debug' },
      history: [],
      selection: {},
      edit: null,
    })
    expect(parsed.tabs[0].drafts['apps/Deployment'].preset).toBe('debug')
    expect(equalTrees(parsed.tabs[0].drafts['apps/Deployment'].root, root)).toBe(true)
    expect(parsed.tabs[1].namespaces).toEqual([])
    expect(parsed.tabs[1].primary.filter).toBeUndefined()
  })

  it('migrates v1: the Primary Pane override moves to `primary`, splitters are dropped', () => {
    const v1 = {
      v: 1 as const,
      activeTab: 't1',
      theme: 'light' as const,
      tabs: [
        {
          id: 't1',
          context: 'prod-eu',
          namespaces: ['payments'],
          primary: { kind: { group: 'apps', version: 'v1', kind: 'Deployment' }, filter: 'api' },
          overrides: { '0': { namespaces: ['payments', 'shared'] }, '2': { namespaces: ['x'] } },
          splitters: { 'apps/Deployment': [0.6, 0.4] },
        },
      ],
    }
    const v2 = migrateV1(v1)
    expect(v2.v).toBe(2)
    expect(v2.tabs[0]).toEqual({ id: 't1', name: undefined, context: 'prod-eu', namespaces: ['payments'], primary: v1.tabs[0].primary, overrides: { primary: { namespaces: ['payments', 'shared'] } } })

    const parsed = parseState(JSON.stringify(v1))!
    expect(parsed.theme).toBe('light')
    expect(parsed.activeId).toBe('t1')
    expect(parsed.tabs[0]).toMatchObject({ overrides: { primary: { namespaces: ['payments', 'shared'] } }, presets: {}, drafts: {}, primary: { filter: 'api' } })
    expect(parsed.tabs[0]).not.toHaveProperty('splitters')
    // Saving writes v2.
    expect(JSON.parse(serializeState(parsed.tabs, parsed.activeId, 'light')).v).toBe(2)
  })

  it('keeps bookmarks, and drops malformed ones', () => {
    const page = { kind: { group: '', version: 'v1', kind: 'Pod' }, namespaces: ['payments'] }
    const good = [{ filter: 'api' }, { filter: '', page }]
    expect(parseState(serializeState([], null, 'dark', [], good))!.bookmarks).toEqual(good)
    const bad = [null, { filter: 3 }, { filter: '' }, { filter: 'x', page: { kind: 'Pod' } }]
    expect(parseState(JSON.stringify({ v: 2, tabs: [], bookmarks: bad }))!.bookmarks).toEqual([])
    expect(parseState('{"v":2,"tabs":[]}')!.bookmarks).toEqual([])
  })

  it('rejects empty, corrupt or unknown versions', () => {
    expect(parseState('')).toBeNull()
    expect(parseState('{nope')).toBeNull()
    expect(parseState('{"v":3,"tabs":[]}')).toBeNull()
    expect(parseState('[]')).toBeNull()
  })

  it('tells a newer version from the ones it reads and from garbage', () => {
    expect(['{"v":3}', '{"v":2}', '{"v":1}', '', '{nope', 'null'].map(isNewerState)).toEqual([true, false, false, false, false, false])
  })

  it('skips malformed tabs, drafts and overrides', () => {
    const p = parseState(
      JSON.stringify({
        v: 2,
        activeTab: 'x',
        tabs: [
          { id: 'x' },
          {
            id: 'y',
            context: 'c',
            namespaces: [],
            primary: { kind: { group: '', kind: 'Pod' } },
            overrides: { primary: 'nope', other: { namespaces: ['a', 3] } },
            presets: { '/Pod': 'debug', bad: 4 },
            drafts: { '/Pod': { preset: 'debug', root: 'garbage' }, x: null },
          },
        ],
      }),
    )
    expect(p?.tabs.map((t) => t.id)).toEqual(['y'])
    expect(p?.tabs[0].overrides).toEqual({ other: { namespaces: ['a'] } })
    expect(p?.tabs[0].presets).toEqual({ '/Pod': 'debug' })
    expect(p?.tabs[0].drafts).toEqual({})
  })
})
