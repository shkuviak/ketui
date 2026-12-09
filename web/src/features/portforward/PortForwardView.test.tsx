import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { resetPortForwards } from '@/api/mock/portforward'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'
import { canPortForward, isPortForwards, suggestLocalPort } from './portforward'

beforeAll(() => {
  localStorage.clear()
  setTransport(createMockTransport())
})
afterEach(() => {
  cleanup()
  resetPortForwards()
  useUi.setState({ overlay: null, dialog: null })
})

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

const tab = () => useTabs.getState().tabs[0]
const SERVICE = { group: '', version: 'v1', kind: 'Service' }

describe('port-forward helpers', () => {
  it('suggests an unprivileged local port and knows which kinds forward', () => {
    expect(suggestLocalPort(80)).toBe(8080)
    expect(suggestLocalPort(443)).toBe(8443)
    expect(suggestLocalPort(8080)).toBe(8080)
    expect(suggestLocalPort(80, new Set([8080, 8081]))).toBe(8082)
    expect(canPortForward({ group: '', kind: 'Pod' })).toBe(true)
    expect(canPortForward({ group: '', kind: 'Service' })).toBe(true)
    expect(canPortForward({ group: 'apps', kind: 'StatefulSet' })).toBe(true)
    expect(canPortForward({ group: '', kind: 'ConfigMap' })).toBe(false)
    expect(canPortForward({ group: 'batch', kind: 'Job' })).toBe(false)
  })
})

describe('Port-forward flow', () => {
  it('Shift+F on a Service → dialog → Enter starts; :pf lists it; the badge counts it; Ctrl+D stops', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    act(() => tabActions.setPrimaryKind(tab().id, SERVICE, { select: { context: tab().context, uid: '', name: 'api', namespace: 'payments', kind: SERVICE } }))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })

    // Shift+F opens the dialog with the first port pre-selected and an unprivileged local port.
    key('F', { shiftKey: true })
    await waitFor(() => expect(useUi.getState().dialog?.type).toBe('port-forward'), { timeout: 5000 })
    const dialog = await screen.findByRole('dialog')
    const radios = within(dialog).getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(radios[0]).toHaveAttribute('aria-checked', 'true')
    expect(radios[0]).toHaveTextContent('80 → 8080')
    const local = within(dialog).getByLabelText('Local port') as HTMLInputElement
    expect(local.value).toBe('8080')
    // ↓ picks the next port; the local port follows until edited.
    fireEvent.keyDown(local, { key: 'ArrowDown' })
    await waitFor(() => expect(local.value).toBe('9901'))
    fireEvent.keyDown(local, { key: 'ArrowUp' })
    await waitFor(() => expect(local.value).toBe('8080'))

    fireEvent.submit(local.closest('form')!)
    await waitFor(() => expect(useUi.getState().dialog).toBeNull(), { timeout: 5000 })

    // The status-bar badge shows one running port-forward; clicking it opens the list.
    const badge = await screen.findByRole('button', { name: /1 port-forwards running/ }, { timeout: 5000 })
    fireEvent.click(badge)
    await waitFor(() => expect(isPortForwards(tab().primary.kind)).toBe(true))
    const grid = await screen.findByRole('grid', { name: 'Port-forwards' }, { timeout: 5000 })
    await waitFor(() => expect(within(grid).getAllByRole('row')).toHaveLength(2))
    expect(within(grid).getByText('127.0.0.1:8080')).toHaveAttribute('href', 'http://127.0.0.1:8080')
    expect(within(grid).getByText('8080 → 80')).toBeTruthy()

    // Esc goes back; :pf in the Command Bar opens the list again.
    key('Escape')
    await waitFor(() => expect(tab().primary.kind.kind).toBe('Service'))
    key('k', { ctrlKey: true })
    const input = await screen.findByPlaceholderText(/Kinds, resources/)
    fireEvent.change(input, { target: { value: ':pf' } })
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('Port-forwards: list, open, stop')).toBeTruthy())
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(isPortForwards(tab().primary.kind)).toBe(true))
    await screen.findByRole('grid', { name: 'Port-forwards' }, { timeout: 5000 })

    // Ctrl+D stops it: the list empties and the badge goes away.
    key('d', { ctrlKey: true })
    await waitFor(() => expect(screen.getByText('No port-forwards')).toBeTruthy(), { timeout: 5000 })
    expect(screen.queryByRole('button', { name: /port-forwards running/ })).toBeNull()
  }, 20000)

  it('bulk Ctrl+D stops every marked port-forward', async () => {
    const { api } = await import('@/api/client')
    const { makeRef } = await import('@/lib/k8s')
    for (const port of [18081, 18082, 18083]) await api().portForwards.startPortForward({ ref: makeRef('staging', SERVICE, 'payments', 'api'), remotePort: 80, localPort: port })
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    const { openPortForwards } = await import('./portforward')
    act(() => openPortForwards(tab().id))
    const grid = await screen.findByRole('grid', { name: 'Port-forwards' }, { timeout: 5000 })
    await waitFor(() => expect(within(grid).getAllByRole('row')).toHaveLength(4))
    key(' ')
    key(' ')
    await waitFor(() => expect(screen.getByRole('toolbar', { name: 'Selection' })).toHaveTextContent('2 selected'))
    key('d', { ctrlKey: true })
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'Port-forwards' })).getAllByRole('row')).toHaveLength(2), { timeout: 5000 })
    expect(screen.getByText('127.0.0.1:18083')).toBeTruthy()
  }, 20000)

  it('a read-only Context refuses Shift+F with the read-only toast', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    act(() => tabActions.setContext(tab().id, 'prod-us', ['checkout']))
    act(() => tabActions.setPrimaryKind(tab().id, SERVICE, { select: { context: tab().context, uid: '', name: 'cart', namespace: 'checkout', kind: SERVICE } }))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    key('F', { shiftKey: true })
    await waitFor(() => expect(screen.getByText('Read-only Context')).toBeTruthy())
    expect(useUi.getState().dialog).toBeNull()
  }, 20000)
})
