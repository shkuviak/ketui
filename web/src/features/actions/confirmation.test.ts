import { describe, expect, it } from 'vitest'
import { POD } from '@/lib/k8s'
import type { SelRef } from '@/store/tabs'
import { confirmationState } from './confirmation'
import { protectionOfTargets, type Protection } from './protection'

const t = (name: string, context = 'prod'): SelRef => ({ context, uid: `u-${name}`, name, namespace: 'payments', kind: POD })
const lookup = (ctx: Record<string, Protection>) => (c: string) => ctx[c] ?? { protected: false, readOnly: false }
const prot = (targets: SelRef[], ctx: Record<string, Protection>) => protectionOfTargets(targets, lookup(ctx))
const PROD = { prod: { protected: true, readOnly: false } }

describe('confirmationState', () => {
  it('one resource in a Protected Context: type its exact name, sent as confirm_name', () => {
    const targets = [t('api-1')]
    const p = prot(targets, PROD)
    expect(confirmationState({ targets, verb: 'delete' }, p, 'api-')).toMatchObject({ needed: true, kind: 'name', expected: 'api-1', satisfied: false })
    expect(confirmationState({ targets, verb: 'delete' }, p, 'api-1')).toMatchObject({ satisfied: true, confirmNames: ['api-1'] })
  })

  it('nothing to type outside a Protected Context, and an empty confirm_name', () => {
    const targets = [t('api-1', 'staging')]
    expect(confirmationState({ targets, verb: 'delete' }, prot(targets, PROD), '')).toMatchObject({ needed: false, satisfied: true, confirmNames: [''] })
  })

  it('several resources: the phrase, spaces normalised; each request then names itself', () => {
    const targets = [t('a'), t('b'), t('c')]
    const p = prot(targets, PROD)
    expect(confirmationState({ targets, verb: 'drain' }, p, '')).toMatchObject({ kind: 'phrase', expected: 'drain 3', satisfied: false })
    expect(confirmationState({ targets, verb: 'drain' }, p, '  drain   3 ')).toMatchObject({ satisfied: true, confirmNames: [] })
  })

  it('a fleet Selection with some Protected resources names how many', () => {
    const targets = [t('a'), t('b', 'staging'), t('c', 'staging')]
    expect(confirmationState({ targets, verb: 'delete' }, prot(targets, PROD), '').expected).toBe('delete 3 (1 protected)')
  })

  it('a bulk action on one resource still asks for the phrase', () => {
    const targets = [t('a')]
    expect(confirmationState({ targets, verb: 'restart', mode: 'phrase' }, prot(targets, PROD), 'restart 1')).toMatchObject({ kind: 'phrase', satisfied: true })
  })

  it('a non-mutating custom command needs no typing, even in a Protected Context', () => {
    const targets = [t('a'), t('b')]
    expect(confirmationState({ targets, verb: 'trace', mutating: false }, prot(targets, PROD), '')).toMatchObject({ needed: false, satisfied: true })
  })

  it('a read-only Context never confirms', () => {
    const targets = [t('a')]
    const p = prot(targets, { prod: { protected: true, readOnly: true } })
    expect(confirmationState({ targets, verb: 'delete' }, p, 'a').satisfied).toBe(false)
  })
})
