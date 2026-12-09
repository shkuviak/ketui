import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import { findSummaryInFeeds } from '@/store/feed'
import App from '@/app/App'

const NODE = { group: '', version: 'v1', kind: 'Node' }
const tab = () => useTabs.getState().tabs[0]

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

const unschedulable = () => {
  const s = findSummaryInFeeds(tab().selection.primary)
  return s?.detail.case === 'node' ? s.detail.value.unschedulable : undefined
}

async function openNode(context: string, name: string) {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
  if (tab().context !== context) act(() => tabActions.setContext(tab().id, context, ['default']))
  act(() => tabActions.setPrimaryKind(tab().id, NODE, { select: { context: tab().context, uid: '', name, namespace: '', kind: NODE } }))
  await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
  await waitFor(() => expect(unschedulable()).toBe(false), { timeout: 5000 })
}

describe('Nodes: cordon, uncordon, drain (US-7.9)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('`u` cordons, `u` again uncordons, without a dialog', async () => {
    await openNode('staging', 'staging-pool-a-7x2k')
    key('u')
    await waitFor(() => expect(unschedulable()).toBe(true), { timeout: 5000 })
    expect(useUi.getState().dialog).toBeNull()
    await screen.findByText('Cordoned staging-pool-a-7x2k', {}, { timeout: 3000 })
    key('u')
    await waitFor(() => expect(unschedulable()).toBe(false), { timeout: 5000 })
  }, 20_000)

  it('Shift+D drains: dialog, then progress in the dock; the Node stays cordoned', async () => {
    await openNode('staging', 'staging-pool-b-m3dn')
    key('D', { shiftKey: true })
    await waitFor(() => expect(useUi.getState().dialog?.type).toBe('drain'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Drain staging-pool-b-m3dn?')).toBeTruthy()
    act(() => within(dialog).getByRole('button', { name: 'Drain' }).click())
    const pane = await screen.findByTestId('command-pane', {}, { timeout: 5000 })
    expect(await within(pane).findByText(/drain staging-pool-b-m3dn --ignore-daemonsets --timeout=5m0s --context=staging/, {}, { timeout: 5000 })).toBeTruthy()
    await waitFor(() => expect(pane.textContent).toContain('node/staging-pool-b-m3dn drained'), { timeout: 10_000, onTimeout: (e) => new Error(`${e.message}\n${pane.textContent}`) })
    expect(pane.querySelector('[data-run-state]')?.getAttribute('data-run-state')).toBe('ok')
    expect(unschedulable()).toBe(true)
    await screen.findByText('Drain node/staging-pool-b-m3dn', {}, { timeout: 3000 })
  }, 25_000)

  it('in a Protected Context, cordon asks for the name', async () => {
    await openNode('prod-eu', 'ip-10-0-12-40.eu-west-1.compute.internal')
    key('u')
    await waitFor(() => expect(useUi.getState().dialog?.type).toBe('confirm-name'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getAllByText('Confirm cordon').length).toBeGreaterThan(0)
  }, 20_000)
})
