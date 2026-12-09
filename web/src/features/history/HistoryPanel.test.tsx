import { afterEach, describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { HistoryPanel } from './HistoryPanel'
import { newTabState, tabActions, useTabs, type Tab } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { startVisitRecorder, visitActions } from '@/store/visits'

const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
const POD = { group: '', version: 'v1', kind: 'Pod' }
const SVC = { group: '', version: 'v1', kind: 'Service' }
const tab = (): Tab => useTabs.getState().tabs.find((t) => t.id === useTabs.getState().activeId)!

let stop: (() => void) | undefined
afterEach(() => {
  stop?.()
  act(() => ui.close())
  visitActions.clear()
})

describe('HistoryPanel (US-5.9)', () => {
  it('lists visited pages and reopens one with its filter', () => {
    tabActions.hydrate([], null)
    tabActions.add(newTabState('staging', ['payments'], DEPLOY))
    stop = startVisitRecorder()
    tabActions.setFilter(tab().id, 'primary', 'api')
    tabActions.setPrimaryKind(tab().id, POD, { pushHistory: true })
    tabActions.setPrimaryKind(tab().id, SVC, { pushHistory: true })

    render(<HistoryPanel />)
    act(() => ui.open({ type: 'history' }))
    expect(screen.getByText('Services')).toBeTruthy()
    expect(screen.getByText('current')).toBeTruthy()
    expect(screen.getByText('/api')).toBeTruthy()
    // The cursor starts on the previous page.
    expect(screen.getByText('Pods').closest('[cmdk-item]')?.getAttribute('data-selected')).toBe('true')

    const input = screen.getByPlaceholderText(/Search pages/)
    fireEvent.change(input, { target: { value: 'deploy' } })
    expect(screen.queryByText('Pods')).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(useUi.getState().overlay).toBeNull()
    expect(tab().primary).toMatchObject({ kind: DEPLOY, filter: 'api' })
    expect(tab().history.at(-1)?.kind.kind).toBe('Service')
  })
})
