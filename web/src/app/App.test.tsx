import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from './App'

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

describe('App against the mock transport', () => {
  it('boots with one Tab on the current Context showing Pods, then drives selection, Command Bar and dialogs by keyboard', async () => {
    render(<App />)
    // US-1.2: first launch → one Tab on the current Context, default namespace, Pods.
    await waitFor(() => expect(useTabs.getState().tabs).toHaveLength(1), { timeout: 5000 })
    const tab = useTabs.getState().tabs[0]
    expect(tab.context).toBe('staging')
    expect(tab.namespaces).toEqual(['payments'])
    expect(tab.primary.kind.kind).toBe('Pod')

    // Rows arrive and the first row is auto-selected.
    await waitFor(() => expect(screen.getAllByRole('row').length).toBeGreaterThan(3), { timeout: 5000 })
    await waitFor(() => expect(useTabs.getState().tabs[0].selection.primary).toBeDefined())
    const first = useTabs.getState().tabs[0].selection.primary!.name
    key('j')
    await waitFor(() => expect(useTabs.getState().tabs[0].selection.primary?.name).not.toBe(first))

    // Command Bar with k9s syntax switches kind.
    key('k', { ctrlKey: true })
    expect(useUi.getState().overlay?.type).toBe('command')
    const input = await screen.findByPlaceholderText(/Kinds, resources/)
    fireEvent.change(input, { target: { value: 'deploy' } })
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getAllByText('Deployments').length).toBeGreaterThan(0))
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(useTabs.getState().tabs[0].primary.kind.kind).toBe('Deployment'))
    expect(useUi.getState().overlay).toBeNull()

    // Linked panes from the Layout (Pods, Events) appear.
    await waitFor(() => expect(screen.getAllByText('Pods').length).toBeGreaterThan(0))
    await waitFor(() => expect(screen.getAllByText('Events').length).toBeGreaterThan(0))

    // Back restores Pods.
    key('Escape')
    await waitFor(() => expect(useTabs.getState().tabs[0].primary.kind.kind).toBe('Pod'))

    // Help overlay is generated from registrations.
    key('?')
    await waitFor(() => expect(screen.getAllByText('Keyboard shortcuts').length).toBeGreaterThan(0))
    expect(screen.getAllByText('Next row').length).toBeGreaterThan(0)
  }, 20000)

  it('protected Context: delete needs the typed name; logs open in the dock', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    const { tabActions } = await import('@/store/tabs')
    const id = useTabs.getState().tabs[0].id
    act(() => tabActions.setContext(id, 'prod-eu', ['payments']))
    await waitFor(() => expect(useTabs.getState().tabs[0].selection.primary).toBeDefined(), { timeout: 5000 })
    const sel = useTabs.getState().tabs[0].selection.primary!

    key('d', { ctrlKey: true })
    await waitFor(() => expect(useUi.getState().dialog?.type).toBe('delete'))
    const submit = await screen.findByRole('button', { name: 'Delete' })
    expect(submit).toBeDisabled()
    const confirm = screen.getByLabelText('Confirm resource name')
    fireEvent.change(confirm, { target: { value: sel.name.slice(0, -1) } })
    expect(submit).toBeDisabled()
    fireEvent.change(confirm, { target: { value: sel.name } })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)
    await waitFor(() => expect(useUi.getState().dialog).toBeNull(), { timeout: 5000 })

    // Logs of the (next) selected pod open in the dock.
    await waitFor(() => expect(useTabs.getState().tabs[0].selection.primary).toBeDefined())
    key('l')
    await waitFor(() => expect(useTabs.getState().tabs[0].dock.panes[0]?.type).toBe('logs'))
    expect(useTabs.getState().tabs[0].focus).toBe('dock')
    key('q')
    await waitFor(() => expect(useTabs.getState().tabs[0].dock.panes).toHaveLength(0))
  }, 20000)
})
