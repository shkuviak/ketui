import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

const tab = () => useTabs.getState().tabs[0]

describe('dock: minimise / maximise', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('`z` folds the dock to its tab strip and back, `Z` maximises; the dock never remounts', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    const target = tab().selection.primary!
    act(() => tabActions.openDock(tab().id, { type: 'describe', target, opts: {} }))
    act(() => tabActions.openDock(tab().id, { type: 'yaml', target, opts: {} }))
    const dock = await screen.findByTestId('dock')
    expect(tab().focus).toBe('dock')

    // z: minimised, panes kept, focus back on the Primary Pane.
    key('z')
    expect(tab().dock.minimized).toBe(true)
    expect(tab().dock.panes).toHaveLength(2)
    expect(tab().focus).toBe('primary')
    expect(screen.getByTestId('dock')).toBe(dock)
    expect(dock).toHaveAttribute('data-minimized')
    // Tab cycling skips a minimised dock.
    key('Tab')
    expect(tab().focus).not.toBe('dock')

    // z from the Primary Pane restores it, focused.
    act(() => tabActions.focus(tab().id, 'primary'))
    key('z')
    expect(tab().dock.minimized).toBe(false)
    expect(tab().focus).toBe('dock')
    expect(screen.getByTestId('dock')).toBe(dock)

    // Z maximises, Z again restores; Z from minimised maximises directly.
    key('Z')
    expect(tab().dock.maximized).toBe(true)
    expect(screen.getByTestId('dock')).toBe(dock)
    key('Z')
    expect(tab().dock.maximized).toBe(false)
    key('z')
    key('Z')
    expect(tab().dock).toMatchObject({ minimized: false, maximized: true })
    expect(tab().focus).toBe('dock')

    // Clicking the strip of a minimised dock restores it.
    key('z')
    expect(tab().dock.minimized).toBe(true)
    fireEvent.mouseDown(within(dock).getAllByText('yaml')[0])
    expect(tab().dock.minimized).toBe(false)

    // Opening a pane unfolds the dock; closing the last one forgets the state.
    key('z')
    act(() => tabActions.openDock(tab().id, { type: 'graph', target, opts: {} }))
    expect(tab().dock.minimized).toBe(false)
    key('z')
    for (const p of [...tab().dock.panes]) act(() => tabActions.closeDock(tab().id, p.id))
    expect(tab().dock).toMatchObject({ panes: [], minimized: false, maximized: false })
  }, 20_000)
})
