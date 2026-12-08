import { beforeEach, describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ContextInfoSchema } from '@/gen/ketui/v1/services_pb'
import { useCluster } from '@/store/cluster'
import { useUi } from '@/store/ui'
import { POD } from '@/lib/k8s'
import { actionsFor } from './actions'
import { askConfirmName, confirmationSatisfied, confirmNameFor, protectionOf } from './protection'

const target = { uid: 'u1', name: 'api-7f9c-x2', namespace: 'payments', kind: POD }

beforeEach(() => {
  useCluster.setState({
    contexts: [
      create(ContextInfoSchema, { name: 'staging' }),
      create(ContextInfoSchema, { name: 'prod-eu', protected: true }),
      create(ContextInfoSchema, { name: 'prod-us', protected: true, readOnly: true }),
    ],
  })
  useUi.setState({ dialog: null })
})

describe('confirmation rules (US-7.2, US-12.2)', () => {
  it('normal Context: no typing needed, confirm_name empty', () => {
    const p = protectionOf('staging')
    expect(confirmationSatisfied(p, target.name, '')).toBe(true)
    expect(confirmNameFor(p, 'whatever')).toBe('')
  })

  it('Protected Context: the exact name must be typed', () => {
    const p = protectionOf('prod-eu')
    expect(confirmationSatisfied(p, target.name, '')).toBe(false)
    expect(confirmationSatisfied(p, target.name, 'api-7f9c')).toBe(false)
    expect(confirmationSatisfied(p, target.name, 'API-7F9C-X2')).toBe(false)
    expect(confirmationSatisfied(p, target.name, target.name)).toBe(true)
    expect(confirmNameFor(p, target.name)).toBe(target.name)
  })

  it('read-only Context: never satisfied, mutating actions hidden', () => {
    const p = protectionOf('prod-us')
    expect(confirmationSatisfied(p, target.name, target.name)).toBe(false)
    const ids = actionsFor(POD, true).map((a) => a.id)
    expect(ids).toContain('yaml')
    expect(ids).toContain('logs')
    expect(ids).not.toContain('delete')
    expect(ids).not.toContain('shell')
    expect(ids).not.toContain('edit')
  })

  it('askConfirmName resolves "" without a dialog in normal Contexts', async () => {
    await expect(askConfirmName('t', 'staging', target, 'apply')).resolves.toBe('')
    expect(useUi.getState().dialog).toBeNull()
  })

  it('askConfirmName opens the type-the-name dialog in Protected Contexts', async () => {
    const p = askConfirmName('t', 'prod-eu', target, 'apply')
    const d = useUi.getState().dialog
    expect(d?.type).toBe('confirm-name')
    if (d?.type === 'confirm-name') d.onConfirm(target.name)
    await expect(p).resolves.toBe(target.name)
  })

  it('askConfirmName resolves null on cancel and in read-only Contexts', async () => {
    const p = askConfirmName('t', 'prod-eu', target, 'apply')
    const d = useUi.getState().dialog
    if (d?.type === 'confirm-name') d.onCancel()
    await expect(p).resolves.toBeNull()
    await expect(askConfirmName('t', 'prod-us', target, 'apply')).resolves.toBeNull()
  })
})

describe('actions per kind', () => {
  it('s is Shell on pods and Scale on deployments; r only on restartable kinds', () => {
    const pod = actionsFor(POD, false)
    expect(pod.find((a) => a.keys.includes('s'))?.id).toBe('shell')
    expect(pod.find((a) => a.id === 'restart')).toBeUndefined()
    const dep = actionsFor({ group: 'apps', kind: 'Deployment' }, false)
    expect(dep.find((a) => a.keys.includes('s'))?.id).toBe('scale')
    expect(dep.find((a) => a.id === 'restart')).toBeDefined()
    expect(actionsFor({ group: '', kind: 'ConfigMap' }, false).find((a) => a.id === 'logs')).toBeUndefined()
  })
})
