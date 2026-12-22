import { beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { KindSchema } from '@/gen/ketui/v1/types_pb'

const getKind = vi.fn()
vi.mock('@/api/client', () => ({ api: () => ({ resources: { getKind } }) }))

import { kindSettled, knownKinds, loadKind, useCluster } from './cluster'

const widget = { group: 'example.com', version: 'v1', kind: 'Widget' }
const bare = create(KindSchema, { ...widget, resource: 'widgets' })
const full = create(KindSchema, { ...widget, resource: 'widgets', columns: [{ key: 'size', title: 'Size' }] })
const pod = create(KindSchema, { version: 'v1', kind: 'Pod', resource: 'pods' })
const settled = () => kindSettled(useCluster.getState(), 'c', widget)
const known = () => knownKinds(useCluster.getState(), 'c')

describe('a kind that is not built in', () => {
  beforeEach(() => {
    getKind.mockReset()
    useCluster.setState({ builtinKinds: [pod], kinds: {}, kindsError: {}, openedKinds: {} })
  })

  it('is known before discovery answers, and keeps its columns after', async () => {
    getKind.mockResolvedValue({ kind: full })
    expect(settled()).toBe(false)
    await loadKind('c', widget)
    expect(settled()).toBe(true)
    expect(known()).toEqual([pod, full])
    useCluster.setState({ kinds: { c: [pod, bare] } })
    expect(known()).toEqual([pod, full])
    expect(known()).toBe(known()) // a selector needs a stable result
    await loadKind('c', widget)
    expect(getKind).toHaveBeenCalledTimes(1)
  })

  it('falls back to discovery when it cannot be read', async () => {
    getKind.mockRejectedValue(new Error('no'))
    await loadKind('c', widget)
    expect(settled()).toBe(false)
    useCluster.setState({ kinds: { c: [pod, bare] } })
    expect(settled()).toBe(true)
    expect(known()).toEqual([pod, bare])
  })

  it('is not asked for when it is built in', async () => {
    await loadKind('c', { group: '', version: 'v1', kind: 'Pod' })
    expect(getKind).not.toHaveBeenCalled()
  })
})
