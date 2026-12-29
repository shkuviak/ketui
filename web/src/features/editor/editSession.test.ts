import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { refFromSel } from '@/features/actions/navigate'
import type { SelRef } from '@/store/tabs'
import { createEditSession, isDirty, type EditSession } from './editSession'
import { mayDiscard } from './unsaved'

const target: SelRef = { context: 'staging', uid: '', name: 'api-config', namespace: 'payments', kind: { group: '', version: 'v1', kind: 'ConfigMap' } }
let session: EditSession
let end: () => void
const state = () => session.store.getState()
const ready = () => vi.waitFor(() => expect(state().status).toBe('ready'))
/** Replaces the value of a `data` key. */
const withData = (yaml: string, key: string, value: string) => yaml.replace(new RegExp(`${key}: .*`), `${key}: ${value}`)

/** Someone else changes the resource. */
async function changeInCluster(key: string, value: string) {
  const ref = refFromSel(target)
  const o = await api().resources.getObject({ ref })
  await api().resources.apply({ ref, yaml: withData(o.yaml, key, value), resourceVersion: o.resourceVersion })
}

beforeEach(async () => {
  setTransport(createMockTransport())
  session = createEditSession('t', 'd', target)
  end = session.open()
  await ready()
})
afterEach(() => {
  end()
  vi.restoreAllMocks()
})

describe('edit session', () => {
  it('applies an edit, which then is the base', async () => {
    const edited = withData(state().text, 'LOG_LEVEL', 'warn')
    session.change(edited)
    expect(isDirty(state())).toBe(true)
    const rv = state().base.rv
    expect(await session.apply(0)).toBe(true)
    expect(isDirty(state())).toBe(false)
    expect(state().base.yaml).toBe(edited)
    expect(state().base.rv).not.toBe(rv)
  })

  it('keeps the edits on top of the latest version after a conflict', async () => {
    session.change(withData(state().text, 'LOG_LEVEL', 'error'))
    await changeInCluster('LOG_LEVEL', 'trace')
    expect(await session.apply(0)).toBe(false)
    expect(state().conflict?.yaml).toContain('LOG_LEVEL: trace')
    expect(await session.apply(0)).toBe(false) // nothing to apply before choosing

    expect(session.reopenOnLatest()).toBe(state().text)
    expect(state().conflict).toBeNull()
    expect(state().base.yaml).toContain('LOG_LEVEL: trace')
    expect(state().text).toContain('LOG_LEVEL: error')
    expect(await session.apply(0)).toBe(true)
  })

  it('takes the latest version when the edits are discarded after a conflict', async () => {
    session.change(withData(state().text, 'LOG_LEVEL', 'fatal'))
    await changeInCluster('LOG_LEVEL', 'notice')
    await session.apply(0)
    session.discard()
    expect(state().text).toContain('LOG_LEVEL: notice')
    expect(isDirty(state())).toBe(false)
  })

  it('wants to be asked twice with schema issues, for the same text', async () => {
    session.change(withData(state().text, 'LOG_LEVEL', 'a'))
    expect(await session.apply(2)).toBe(false)
    session.change(withData(state().text, 'LOG_LEVEL', 'b'))
    expect(await session.apply(2)).toBe(false)
    expect(await session.apply(2)).toBe(true)
  })

  it('keeps the edit when it cannot be applied', async () => {
    session.change('a: [')
    expect(await session.apply(0)).toBe(false) // syntax
    const edited = withData(state().base.yaml, 'LOG_LEVEL', 'x')
    session.change(edited)
    vi.spyOn(api().resources, 'apply').mockRejectedValueOnce(new Error('admission refused'))
    expect(await session.apply(0)).toBe(false)
    expect(state()).toMatchObject({ text: edited, applying: false, conflict: null })
  })

  it('asks before losing edits, until the session ends', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    expect(mayDiscard([{ id: 'd' }])).toBe(true)
    session.change('mine')
    session.reload()
    expect(state()).toMatchObject({ status: 'ready', text: 'mine' })
    expect(mayDiscard([{ id: 'other' }, { id: 'd' }])).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(2)

    confirm.mockReturnValue(true)
    session.reload()
    await ready()
    expect(state().text).toContain('kind: ConfigMap')

    session.change('mine')
    end()
    expect(mayDiscard([{ id: 'd' }])).toBe(true)
    expect(confirm).toHaveBeenCalledTimes(3)
  })
})
