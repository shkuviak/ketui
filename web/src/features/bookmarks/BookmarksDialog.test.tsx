import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { bookmarkActions, useBookmarks } from '@/store/bookmarks'
import { newTabState, tabActions, useTabs, type Tab } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { PROBLEMS } from '@/features/problems/problems'
import { BookmarksDialog } from './BookmarksDialog'

const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
const POD = { group: '', version: 'v1', kind: 'Pod' }
const tab = (): Tab => useTabs.getState().tabs.find((t) => t.id === useTabs.getState().activeId)!
const input = () => screen.getByPlaceholderText(/Search bookmarks/)
const enter = () => fireEvent.keyDown(input(), { key: 'Enter' })
const openDialog = () => act(() => ui.open({ type: 'bookmarks' }))
const switchKind = (kind: typeof POD) => act(() => tabActions.setPrimaryKind(tab().id, kind, { pushHistory: true }))

beforeEach(() => {
  tabActions.hydrate([], null)
  tabActions.add(newTabState('staging', ['payments'], DEPLOY))
  render(<BookmarksDialog />)
})
afterEach(() => {
  act(() => ui.close())
  cleanup()
  bookmarkActions.hydrate([])
})

describe('Bookmarks (US-5.12)', () => {
  it('saves a new filter with Enter, which then follows the kind until it is cleared', () => {
    act(() => tabActions.setFilter(tab().id, 'primary', 'api'))
    openDialog()
    enter()
    expect(useBookmarks.getState().bookmarks).toEqual([{ filter: 'api' }])
    expect(useUi.getState().overlay).toBeNull()

    switchKind(POD)
    expect(tab().primary).toEqual({ kind: POD, filter: 'api' })
    act(() => tabActions.setFilter(tab().id, 'primary', ''))
    switchKind(DEPLOY)
    expect(tab().primary.filter).toBeUndefined()
  })

  it('applies the last used filter with Enter, on the kind shown', () => {
    act(() => bookmarkActions.hydrate([{ filter: 'api' }, { filter: 'web' }]))
    openDialog()
    enter()
    expect(tab().primary).toEqual({ kind: DEPLOY, filter: 'api' })
  })

  it('opens a page bookmark, and Back returns', () => {
    act(() => bookmarkActions.hydrate([{ filter: 'web', page: { kind: POD, namespaces: ['shop'] } }]))
    openDialog()
    enter()
    expect(tab()).toMatchObject({ context: 'staging', namespaces: ['shop'], primary: { kind: POD, filter: 'web' } })
    act(() => void tabActions.back(tab().id))
    expect(tab()).toMatchObject({ namespaces: ['payments'], primary: { kind: DEPLOY } })
  })

  it('still offers to save after a search', () => {
    act(() => bookmarkActions.hydrate([{ filter: 'web' }]))
    openDialog()
    fireEvent.change(input(), { target: { value: 'nothing' } })
    expect(screen.getByText('No bookmark matches')).toBeTruthy()
    act(() => ui.close())
    act(() => tabActions.setFilter(tab().id, 'primary', 'api'))
    openDialog()
    expect(screen.getByText('Save this filter').closest('[cmdk-item]')?.getAttribute('data-selected')).toBe('true')
  })

  it('removes the bookmark under the cursor with Shift+Delete', () => {
    act(() => bookmarkActions.hydrate([{ filter: 'api' }, { filter: 'web' }]))
    openDialog()
    fireEvent.keyDown(input(), { key: 'Delete', shiftKey: true })
    expect(useBookmarks.getState().bookmarks).toEqual([{ filter: 'web' }])
  })
})

describe('a bookmarked filter on a kind change', () => {
  it('is not kept when only typed, or bookmarked with a page', () => {
    bookmarkActions.hydrate([{ filter: 'api', page: { kind: DEPLOY, namespaces: [] } }])
    act(() => tabActions.setFilter(tab().id, 'primary', 'api'))
    switchKind(POD)
    expect(tab().primary.filter).toBeUndefined()
  })

  it('never hides Problems', () => {
    bookmarkActions.hydrate([{ filter: 'api' }])
    act(() => tabActions.setFilter(tab().id, 'primary', 'api'))
    act(() => tabActions.setPrimaryKind(tab().id, PROBLEMS, { pushHistory: true }))
    expect(tab().primary.filter).toBeUndefined()
  })
})
