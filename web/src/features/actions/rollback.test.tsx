import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport, api } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { DEPLOYMENT } from '@/lib/k8s'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import { refFromSel } from './navigate'
import App from '@/app/App'

const tab = () => useTabs.getState().tabs[0]

function key(k: string) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
  })
}

describe('rollout history and roll back (US-7.15)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('`R` on a Deployment lists its revisions; ↵ rolls back to the previous one', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    act(() => tabActions.setContext(tab().id, 'staging', ['payments']))
    act(() =>
      tabActions.setPrimaryKind(tab().id, DEPLOYMENT, { select: { context: 'staging', uid: '', name: 'grafana', namespace: 'monitoring', kind: DEPLOYMENT }, namespaces: ['monitoring'] }),
    )
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    const target = tab().selection.primary!

    key('R')
    const dialog = await screen.findByRole('dialog')
    const list = within(dialog).getByRole('listbox', { name: 'Revisions' })
    await waitFor(() => expect(within(list).getAllByRole('option').length).toBe(2), { timeout: 5000 })
    const [current, previous] = within(list).getAllByRole('option')
    expect(current.textContent).toContain('#3')
    expect(current.textContent).toContain('current')
    // The previous revision is picked first, like `kubectl rollout undo`.
    expect(previous.getAttribute('aria-selected')).toBe('true')
    expect(previous.textContent).toContain('grafana/grafana:11.2.9')

    act(() => fireEvent.submit(dialog.querySelector('form')!))
    await waitFor(() => expect(useUi.getState().dialog).toBeNull(), { timeout: 5000 })
    const res = await api().resources.rolloutHistory({ ref: refFromSel(target) })
    expect(res.revisions[0]).toMatchObject({ current: true, images: ['grafana/grafana:11.2.9'] })
  }, 20_000)
})
