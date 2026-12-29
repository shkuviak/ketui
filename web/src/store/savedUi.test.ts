import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { useBookmarks } from './bookmarks'
import { useCluster } from './cluster'
import { serializeState } from './persist'
import { keepUiState, useRestoreError } from './savedUi'
import { newTabState, tabActions, useTabs } from './tabs'

const saved = [newTabState('prod-eu', ['a']), newTabState('staging', ['b'])]
let stop = () => {}
const stored = async () => (await api().state.getState({})).uiStateJson
const store = (uiStateJson: string) => api().state.saveState({ uiStateJson })
const tabs = () => useTabs.getState().tabs
const hydrated = () => vi.waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 3000 })

beforeEach(async () => {
  localStorage.clear()
  setTransport(createMockTransport())
  useTabs.setState({ tabs: [], activeId: null, hydrated: false })
  useBookmarks.setState({ bookmarks: [] })
  useCluster.setState({ contexts: (await api().contexts.listContexts({})).contexts, contextsLoaded: true })
})
afterEach(() => {
  stop()
  vi.restoreAllMocks()
})

describe('keepUiState', () => {
  it('restores what was saved, then saves each change', async () => {
    await store(serializeState(saved, saved[1].id, 'dark', [], [{ filter: 'api' }]))
    stop = keepUiState()
    await hydrated()
    expect(tabs().map((t) => t.context)).toEqual(['prod-eu', 'staging'])
    expect(useTabs.getState().activeId).toBe(saved[1].id)
    expect(useBookmarks.getState().bookmarks).toEqual([{ filter: 'api' }])
    await new Promise((r) => setTimeout(r)) // saving starts just after
    tabActions.close(saved[0].id)
    await vi.waitFor(async () => expect(JSON.parse(await stored()).tabs).toHaveLength(1), { timeout: 3000 })
  })

  it('starts on the current Context when nothing worth keeping is saved', async () => {
    await store('{corrupt')
    stop = keepUiState()
    await hydrated()
    expect(tabs().map((t) => t.context)).toEqual(['staging'])
    window.dispatchEvent(new Event('pagehide')) // saves at once
    await vi.waitFor(async () => expect(JSON.parse(await stored()).tabs).toHaveLength(1))
  })

  it('asks again when the saved state cannot be read, without writing over it', async () => {
    const json = serializeState(saved, null, 'dark')
    await store(json)
    const save = vi.spyOn(api().state, 'saveState')
    vi.spyOn(api().state, 'getState').mockRejectedValueOnce(new Error('boom'))
    stop = keepUiState()
    await vi.waitFor(() => expect(useRestoreError.getState().error).toContain('boom'))
    window.dispatchEvent(new Event('pagehide'))
    expect(tabs()).toEqual([])
    await hydrated()
    expect(useRestoreError.getState().error).toBe('')
    expect(tabs()).toHaveLength(2)
    expect(save).not.toHaveBeenCalled()
  })

  it('leaves the state of a newer KETUI alone', async () => {
    const newer = '{"v":3,"something":"else"}'
    await store(newer)
    stop = keepUiState()
    await hydrated()
    expect(tabs()).toHaveLength(1)
    await new Promise((r) => setTimeout(r))
    tabActions.add(newTabState('prod-eu', []))
    window.dispatchEvent(new Event('pagehide'))
    await new Promise((r) => setTimeout(r, 1300)) // longer than the debounce
    expect(await stored()).toBe(newer)
  })
})
