import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport, api } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { DEPLOYMENT } from '@/lib/k8s'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import { refFromSel } from './navigate'
import App from '@/app/App'
import { create } from '@bufbuild/protobuf'
import { ContextInfoSchema } from '@/gen/ketui/v1/services_pb'
import { useCluster } from '@/store/cluster'
import { RolloutDialog } from './defs/RolloutDialog'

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

    // The list has the focus: ↵ rolls back without a click.
    await waitFor(() => expect(document.activeElement).toBe(list))
    act(() => void fireEvent.keyDown(list, { key: 'Enter' }))
    await waitFor(() => expect(useUi.getState().dialog).toBeNull(), { timeout: 5000 })
    const res = await api().resources.rolloutHistory({ ref: refFromSel(target) })
    expect(res.revisions[0]).toMatchObject({ current: true, images: ['grafana/grafana:11.2.9'] })
  }, 20_000)

  it('opens in a read-only Context to show the history, with rolling back disabled', async () => {
    useCluster.setState({ contexts: [create(ContextInfoSchema, { name: 'staging', readOnly: true })] })
    const target = { context: 'staging', uid: '', name: 'grafana', namespace: 'monitoring', kind: DEPLOYMENT }
    render(<RolloutDialog d={{ type: 'rollout', tabId: 't', target }} />)
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(1), { timeout: 5000 })
    expect(screen.getAllByText(/Read-only Context/).length).toBeGreaterThan(0)
    expect((screen.getByRole('button', { name: /Roll back/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByLabelText('Confirm resource name')).toBeNull()
  }, 10_000)
})
