import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { KindSchema, type Kind } from '@/gen/ketui/v1/types_pb'
import { parseCommand, rankItems, touchRecent, type PaletteItem } from './rank'

const k = (group: string, kind: string, resource: string, shortNames: string[] = []): Kind => create(KindSchema, { group, version: 'v1', kind, resource, shortNames, namespaced: true, verbs: ['list', 'watch'] })
const kinds = [
  k('', 'Pod', 'pods', ['po']),
  k('apps', 'Deployment', 'deployments', ['deploy']),
  k('', 'Service', 'services', ['svc']),
  k('', 'Namespace', 'namespaces', ['ns']),
  k('apps', 'DaemonSet', 'daemonsets', ['ds']),
  k('cert-manager.io', 'Certificate', 'certificates', ['cert']),
]

const item = (id: string, title: string, group: PaletteItem['group'] = 'Kinds', keywords: string[] = []): PaletteItem => ({ id, title, group, keywords, run: () => {} })

describe('parseCommand (k9s syntax)', () => {
  it('parses kinds by plural, short name, singular and Kind', () => {
    expect(parseCommand(':pods', kinds)).toMatchObject({ type: 'kind', kind: { kind: 'Pod' } })
    expect(parseCommand(':deploy', kinds)).toMatchObject({ type: 'kind', kind: { kind: 'Deployment' } })
    expect(parseCommand('svc', kinds)).toMatchObject({ type: 'kind', kind: { kind: 'Service' } })
    expect(parseCommand('pod', kinds)).toMatchObject({ type: 'kind', kind: { kind: 'Pod' } })
    expect(parseCommand('Certificate', kinds)).toMatchObject({ type: 'kind', kind: { kind: 'Certificate' } })
    expect(parseCommand(':ns', kinds)).toMatchObject({ type: 'kind', kind: { kind: 'Namespace' } })
  })
  it('parses `:kind ns`', () => {
    expect(parseCommand(':pods payments', kinds)).toMatchObject({ type: 'kind', kind: { kind: 'Pod' }, namespace: 'payments' })
  })
  it('parses ctx, ns, rename, theme and protection commands', () => {
    expect(parseCommand(':ctx', kinds)).toEqual({ type: 'context', query: '' })
    expect(parseCommand('ctx staging', kinds)).toEqual({ type: 'context', query: 'staging' })
    expect(parseCommand(':ns payments', kinds)).toEqual({ type: 'namespace', namespace: 'payments' })
    expect(parseCommand(':rename my tab', kinds)).toEqual({ type: 'rename', name: 'my tab' })
    expect(parseCommand('theme Dark', kinds)).toEqual({ type: 'theme', theme: 'dark' })
    expect(parseCommand(':protect', kinds)).toMatchObject({ type: 'protect', on: true, readOnly: false })
    expect(parseCommand(':protect read-only', kinds)).toMatchObject({ type: 'protect', on: true, readOnly: true })
    expect(parseCommand(':unprotect', kinds)).toEqual({ type: 'protect', on: false })
  })
  it('returns none for free text', () => {
    expect(parseCommand('api-gat', kinds)).toEqual({ type: 'none' })
    expect(parseCommand('   ', kinds)).toEqual({ type: 'none' })
  })
})

describe('rankItems', () => {
  const items = [
    item('kind:apps/Deployment', 'Deployments', 'Kinds', ['deployments', 'deploy']),
    item('kind:apps/DaemonSet', 'DaemonSets', 'Kinds', ['daemonsets', 'ds']),
    item('res:1', 'api-gateway', 'Resources'),
    item('res:2', 'payments-api', 'Resources'),
    item('cmd:scale', 'Scale (selection)', 'Commands', ['scale']),
  ]

  it('drops non-matching items and ranks prefix/exact matches first', () => {
    const r = rankItems(items, 'deploy', {})
    expect(r[0].item.id).toBe('kind:apps/Deployment')
    expect(r.find((x) => x.item.id === 'res:1')).toBeUndefined()
  })

  it('fuzzy-matches resource names', () => {
    const r = rankItems(items, 'api-gat', {})
    expect(r[0].item.id).toBe('res:1')
  })

  it('prefers short-name keywords (ds → DaemonSets)', () => {
    expect(rankItems(items, 'ds', {})[0].item.id).toBe('kind:apps/DaemonSet')
  })

  it('ranks recently used entries first (US-6.4)', () => {
    const now = 1_000_000_000
    const recents = touchRecent({}, 'res:2', now - 60_000)
    // "api" matches both resources; the recently used one wins.
    const r = rankItems(items, 'api', recents, now)
    expect(r[0].item.id).toBe('res:2')
    // Empty query: recents come first.
    expect(rankItems(items, '', recents, now)[0].item.id).toBe('res:2')
  })

  it('more recent beats older', () => {
    const now = 1_000_000_000
    let rec = touchRecent({}, 'cmd:scale', now - 3 * 86_400_000)
    rec = touchRecent(rec, 'kind:apps/DaemonSet', now - 1000)
    const r = rankItems(items, '', rec, now)
    expect(r[0].item.id).toBe('kind:apps/DaemonSet')
    expect(r[1].item.id).toBe('cmd:scale')
  })

  it('caps the recency list', () => {
    let rec = {}
    for (let i = 0; i < 60; i++) rec = touchRecent(rec, `x${i}`, i)
    expect(Object.keys(rec)).toHaveLength(50)
    expect(rec).toHaveProperty('x59')
    expect(rec).not.toHaveProperty('x0')
  })
})
