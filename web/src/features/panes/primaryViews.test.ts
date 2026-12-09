import { describe, expect, it } from 'vitest'
import { DEPLOYMENT, POD, kindKey } from '@/lib/k8s'
import { pageLabel } from '@/store/visits'
import { PRIMARY_VIEWS, layoutKindOf, primaryViewOf } from './primaryViews'

const sel = { context: 'staging', uid: 'u', name: 'api', namespace: 'payments', kind: DEPLOYMENT }

describe('Primary views', () => {
  it('are pseudo-kinds of their own group, one per kind, each with its App Command', () => {
    expect(new Set(PRIMARY_VIEWS.map((v) => kindKey(v.kind))).size).toBe(PRIMARY_VIEWS.length)
    expect(new Set(PRIMARY_VIEWS.map((v) => v.command.id)).size).toBe(PRIMARY_VIEWS.length)
    for (const v of PRIMARY_VIEWS) {
      expect(v.kind.group).toBe('ketui.dev')
      expect(v.command.run).toBeTypeOf('function')
    }
  })

  it('are found by kind; a real kind is not one', () => {
    expect(primaryViewOf({ group: 'ketui.dev', kind: 'Timeline' })?.label).toBe('Timeline')
    expect(primaryViewOf(POD)).toBeUndefined()
    expect(primaryViewOf(undefined)).toBeUndefined()
  })

  it('give the Layout of their selected resource, or none', () => {
    const problems = { group: 'ketui.dev', kind: 'Problems', version: '' }
    const pf = { group: 'ketui.dev', kind: 'PortForwards', version: '' }
    expect(layoutKindOf({ primary: { kind: problems }, selection: { primary: sel } })).toEqual(DEPLOYMENT)
    expect(layoutKindOf({ primary: { kind: problems }, selection: {} })).toBeUndefined()
    expect(layoutKindOf({ primary: { kind: pf }, selection: { primary: sel } })).toBeUndefined()
    expect(layoutKindOf({ primary: { kind: POD }, selection: {} })).toEqual(POD)
  })

  it('name their pages in the page history and the back trail', () => {
    for (const v of PRIMARY_VIEWS) expect(pageLabel({ kind: v.kind })).toBe(v.label)
  })
})
