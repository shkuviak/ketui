import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'

const INGRESS = { group: 'networking.k8s.io', version: 'v1', kind: 'Ingress' }
const tab = () => useTabs.getState().tabs.find((t) => t.id === useTabs.getState().activeId)!

function key(k: string) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
  })
}

async function openIngress(namespace: string, name: string) {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
  if (tab().context !== 'staging') act(() => tabActions.setContext(tab().id, 'staging', [namespace]))
  act(() => tabActions.setNamespaces(tab().id, [namespace]))
  act(() => tabActions.setPrimaryKind(tab().id, INGRESS, { select: { context: 'staging', uid: '', name, namespace, kind: INGRESS } }))
  await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
}

describe('open the URL an Ingress serves (US-7.13)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('`o` opens the only URL right away', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await openIngress('payments', 'api')
    key('o')
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://api.payments.acme.io/', '_blank', 'noopener'))
    expect(useUi.getState().overlay).toBeNull()
  }, 20_000)

  it('several URLs: `o` lists them, ↵ opens the chosen one', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await openIngress('checkout', 'web')
    key('o')
    await waitFor(() => expect(useUi.getState().overlay?.type).toBe('urls'))
    expect(open).not.toHaveBeenCalled()
    await screen.findByText('https://shop.acme.io/')
    const input = screen.getByPlaceholderText('web: open URL')
    act(() => void fireEvent.change(input, { target: { value: 'www' } }))
    act(() => void fireEvent.keyDown(input, { key: 'Enter' }))
    expect(open).toHaveBeenCalledWith('https://www.shop.acme.io/', '_blank', 'noopener')
    expect(useUi.getState().overlay).toBeNull()
  }, 20_000)
})
