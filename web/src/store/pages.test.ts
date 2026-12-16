import { beforeEach, describe, expect, it } from 'vitest'
import { DEPLOYMENT, POD } from '@/lib/k8s'
import { HISTORY_CAP, changesScope, scopeLabel } from './pages'
import { newTabState, tabActions, useTabs, type SelRef } from './tabs'

const tab = () => useTabs.getState().tabs[0]
const sel = (name: string, namespace = 'payments', kind = POD): SelRef => ({ context: 'staging', uid: `u-${name}`, name, namespace, kind })

beforeEach(() => {
  const t = newTabState('staging', ['payments'])
  useTabs.setState({ tabs: [t], activeId: t.id })
})

describe('back history (page stack)', () => {
  it('Esc after `:po kube-system` comes back to the previous kind and its Namespace Scope', () => {
    const id = tab().id
    tabActions.setPrimaryKind(id, DEPLOYMENT, { pushHistory: true })
    tabActions.setPrimaryKind(id, POD, { namespaces: ['kube-system'], pushHistory: true })
    expect(tab().namespaces).toEqual(['kube-system'])
    expect(tabActions.back(id)).toBe(true)
    expect(tab().primary.kind).toEqual(DEPLOYMENT)
    expect(tab().namespaces).toEqual(['payments'])
  })

  it('a Namespace Scope change is a step of its own; Esc restores the previous scope', () => {
    const id = tab().id
    tabActions.setFilter(id, 'primary', 'api')
    tabActions.select(id, 'primary', sel('api-1'))
    tabActions.setNamespaces(id, ['kube-system'])
    expect(tab().history).toHaveLength(1)
    expect(tab().selection.primary).toBeUndefined()
    expect(tab().primary.filter).toBe('api') // same page, other scope
    tabActions.back(id)
    expect(tab().namespaces).toEqual(['payments'])
    expect(tab().selection.primary?.name).toBe('api-1')
    expect(tab().history).toHaveLength(0)
  })

  it('choosing the same scope again is not a step', () => {
    tabActions.setNamespaces(tab().id, ['payments'])
    expect(tab().history).toHaveLength(0)
  })

  it('drill-in keeps a resource outside the scope visible, and back drops that override', () => {
    const id = tab().id
    tabActions.select(id, 'primary', sel('web', 'payments', DEPLOYMENT))
    tabActions.drillIn(id, sel('cfg', 'shared'))
    expect(tab().overrides.primary).toEqual({ namespaces: ['payments', 'shared'] })
    expect(tab().selection.primary?.name).toBe('cfg')
    tabActions.back(id)
    expect(tab().overrides.primary).toBeUndefined()
    expect(tab().selection.primary?.name).toBe('web')
  })

  it('page history restore pushes the current page; back returns to it with its scope', () => {
    const id = tab().id
    tabActions.restore(id, { kind: DEPLOYMENT, namespaces: [], filter: 'web', selected: sel('web', 'checkout', DEPLOYMENT) })
    expect(tab().namespaces).toEqual([])
    expect(tab().primary).toEqual({ kind: DEPLOYMENT, filter: 'web' })
    tabActions.back(id)
    expect(tab().namespaces).toEqual(['payments'])
    expect(tab().primary.kind).toEqual(POD)
  })

  it('back several steps at once, and nothing to go back to', () => {
    const id = tab().id
    tabActions.setPrimaryKind(id, DEPLOYMENT, { pushHistory: true })
    tabActions.setNamespaces(id, [])
    tabActions.drillIn(id, sel('api-1'))
    expect(tabActions.back(id, 3)).toBe(true)
    expect(tab().primary.kind).toEqual(POD)
    expect(tab().namespaces).toEqual(['payments'])
    expect(tabActions.back(id)).toBe(false)
  })

  it('keeps the last pages only', () => {
    const id = tab().id
    for (let i = 0; i < HISTORY_CAP + 5; i++) tabActions.drillIn(id, sel(`p${i}`))
    expect(tab().history).toHaveLength(HISTORY_CAP)
    expect(tab().history[0].selected?.name).toBe('p4')
  })

  it('a navigation without pushHistory replaces the page', () => {
    tabActions.setPrimaryKind(tab().id, DEPLOYMENT)
    expect(tab().history).toHaveLength(0)
    expect(tab().primary.kind).toEqual(DEPLOYMENT)
  })
})

describe('scope labels', () => {
  it('says when going back changes the scope', () => {
    expect(changesScope({ kind: POD, namespaces: ['a', 'b'] }, { namespaces: ['b', 'a'] })).toBe(false)
    expect(changesScope({ kind: POD, namespaces: [] }, { namespaces: ['a'] })).toBe(true)
    expect(scopeLabel([])).toBe('all namespaces')
    expect(scopeLabel(['a', 'b'])).toBe('a, b')
  })

  it('selecting by name: a resource of another kind with the same name is a new selection', () => {
    const id = tab().id
    const byName = (kind = POD): SelRef => ({ context: 'staging', uid: '', name: 'api', namespace: 'payments', kind })
    tabActions.select(id, 'primary', byName(DEPLOYMENT))
    tabActions.select(id, 'primary', byName(POD))
    expect(tab().selection.primary?.kind).toEqual(POD)
  })
})
