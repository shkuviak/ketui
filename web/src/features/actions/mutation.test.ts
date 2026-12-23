import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import type { BulkMutation } from '@/store/ui'
import type { SelRef } from '@/store/tabs'
import { BULK } from './bulkMutations'
import { mutate, mutateAll } from './mutation'

const calls = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>)
vi.mock('@/api/client', () => {
  const service = new Proxy({}, { get: (_, method: string) => (req: Record<string, unknown>) => (calls.push([method, req]), Promise.resolve({ changed: true })) })
  return { api: () => ({ resources: service, nodes: service, cronJobs: service }) }
})

const target: SelRef = { context: 'c', uid: 'u', name: 'x', namespace: '', kind: { group: '', version: 'v1', kind: 'Node' } }

// The request each bulk mutation sends, for one resource as for several.
const WANT: Record<BulkMutation, [method: string, fields: Record<string, unknown>, toast: string]> = {
  delete: ['delete', {}, 'Deleted node/x'],
  restart: ['restart', {}, 'Restarting node/x'],
  scale: ['scale', { replicas: 3 }, 'Scaled node/x to 3 replicas'],
  cordon: ['cordon', { unschedulable: true }, 'Cordoned x'],
  uncordon: ['cordon', { unschedulable: false }, 'Uncordoned x'],
}

describe('mutations', () => {
  beforeEach(() => void calls.splice(0))
  afterEach(() => void vi.restoreAllMocks())

  it.each(Object.keys(WANT) as BulkMutation[])('%s sends its own request', async (action) => {
    const ok = vi.spyOn(toast, 'success').mockReturnValue(1)
    const [method, fields, text] = WANT[action]
    const m = BULK[action].mutation({ replicas: 3 })
    expect(await mutate(m, target, 'x')).toBe(true)
    expect(ok.mock.calls[0][0]).toBe(text)
    const res = await mutateAll(m, [target, target], { only: BULK[action].copy.only })
    expect(res.map((r) => r.ok)).toEqual([true, true])
    expect(calls).toHaveLength(3)
    for (const [sent, req] of calls) {
      expect(sent).toBe(method)
      expect(req).toMatchObject(fields)
    }
  })

  it('names what failed', async () => {
    const err = vi.spyOn(toast, 'error').mockReturnValue(1)
    const m = { ...BULK.delete.mutation({ replicas: 0 }), send: () => Promise.reject(new Error('no')) }
    expect(await mutate(m, target, '')).toBe(false)
    expect(err.mock.calls[0][0]).toBe('Delete node/x failed')
  })
})
