import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'
import { isTimeline } from './timeline'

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

describe('Timeline view', () => {
  it('opens with T, drives the Linked Panes, jumps with Enter and goes back with Esc', async () => {
    render(<App />)
    await waitFor(() => expect(tab()?.selection.primary).toBeDefined(), { timeout: 5000 })

    key('T')
    await waitFor(() => expect(isTimeline(tab().primary.kind)).toBe(true))
    expect(tab().history).toHaveLength(1)
    const grid = await waitFor(() => screen.getByRole('grid', { name: 'Timeline' }), { timeout: 5000 })
    // The most recently active resource is selected, and is the Tab's selection.
    await waitFor(() => expect(within(grid).getAllByRole('row', { selected: true })).toHaveLength(1))
    await waitFor(() => expect(tab().selection.primary).toBeDefined())
    // Its events are listed below the lanes.
    expect(screen.getByLabelText('Events of the selected resource')).toBeTruthy()

    key('j')
    const sel = await waitFor(() => {
      const s = tab().selection.primary
      expect(s).toBeDefined()
      return s!
    })

    key('Enter')
    await waitFor(() => expect(tab().primary.kind.kind).toBe(sel.kind.kind))
    expect(tab().selection.primary?.name).toBe(sel.name)

    key('Escape')
    await waitFor(() => expect(isTimeline(tab().primary.kind)).toBe(true))
    await waitFor(() => expect(tab().selection.primary?.name).toBe(sel.name))

    // Warnings only: every lane left has a warning.
    key('w')
    await waitFor(() => expect(screen.getByRole('button', { name: /warnings only/, pressed: true })).toBeTruthy())
    await waitFor(() => {
      const rows = within(screen.getByRole('grid', { name: 'Timeline' })).getAllByRole('row').slice(1)
      expect(rows.length).toBeGreaterThan(0)
      for (const r of rows) expect(r.textContent).toMatch(/▲\d+/)
    })

    // z narrows the window.
    key('z')
    await waitFor(() => expect(screen.getByRole('button', { name: '30m', pressed: true })).toBeTruthy())

    // T again goes back to where we came from.
    key('T')
    await waitFor(() => expect(tab().primary.kind.kind).toBe('Pod'))
  }, 20000)
})
