import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'
import { isProblems } from './problems'

beforeAll(() => {
  localStorage.clear()
  setTransport(createMockTransport())
})
afterEach(() => {
  cleanup()
  useUi.setState({ overlay: null, dialog: null })
})

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

const tab = () => useTabs.getState().tabs[0]

describe('Problems view', () => {
  it('opens with !, drives the Linked Panes, jumps with Enter and goes back with Esc', async () => {
    render(<App />)
    await waitFor(() => expect(tab()?.selection.primary).toBeDefined(), { timeout: 5000 })

    // The status-bar badge shows the counts.
    await waitFor(() => expect(screen.getByRole('button', { name: /errors, .* warnings: open the Problems view/ })).toBeTruthy(), { timeout: 5000 })

    key('!')
    await waitFor(() => expect(isProblems(tab().primary.kind)).toBe(true))
    expect(tab().history).toHaveLength(1)
    await waitFor(() => expect(screen.getByRole('grid', { name: 'Problems' })).toBeTruthy(), { timeout: 5000 })
    // The first (most severe) problem is selected, and its resource is the Tab's selection.
    await waitFor(() => expect(tab().selection.primary?.kind.kind).toBe('Pod'))
    // Pods get the Containers pane and Events, like a selected pod in the Pods view.
    await waitFor(() => expect(screen.getAllByText('Containers').length).toBeGreaterThan(0))
    await waitFor(() => expect(screen.getAllByText('Events').length).toBeGreaterThan(0))

    key('j')
    await waitFor(() => expect(screen.getAllByRole('row', { selected: true }).length).toBeGreaterThan(0))
    const sel = tab().selection.primary!

    key('Enter')
    await waitFor(() => expect(tab().primary.kind.kind).toBe(sel.kind.kind))
    expect(tab().selection.primary?.name).toBe(sel.name)

    key('Escape')
    await waitFor(() => expect(isProblems(tab().primary.kind)).toBe(true))
    expect(tab().selection.primary?.name).toBe(sel.name)

    // ! again goes back to where we came from.
    key('!')
    await waitFor(() => expect(tab().primary.kind.kind).toBe('Pod'))
  }, 20000)
})
