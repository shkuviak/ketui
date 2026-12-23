import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { tabActions, useTabs } from '@/store/tabs'
import { useCluster } from '@/store/cluster'
import { ui, useUi } from '@/store/ui'
import { setTabContexts } from '@/features/tabs/tabCommands'
import App from '@/app/App'

const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
const tab = () => useTabs.getState().tabs.find((t) => t.id === useTabs.getState().activeId)!

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

/** Table rows by Context (row ids are `<context>|<uid>`). */
function rowsOf(context: string): HTMLElement[] {
  return [...primaryGrid().querySelectorAll<HTMLElement>('[data-row-uid]')].filter((r) => r.dataset.rowUid!.startsWith(`${context}|`))
}

async function openFleet(contexts: string[]) {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
  act(() => setTabContexts(tab().id, contexts))
  act(() => tabActions.setPrimaryKind(tab().id, DEPLOY))
  for (const c of contexts) await waitFor(() => expect(screen.getByTestId(`fleet-member-${c}`).dataset.status).toBe('synced'), { timeout: 5000 })
  for (const c of contexts) await waitFor(() => expect(rowsOf(c).length).toBeGreaterThan(0), { timeout: 5000 })
}

const primaryGrid = () => document.querySelector<HTMLElement>('[data-pane$=":primary"] [role=grid]')!

/** Ctrl+click: marks a row for bulk actions. */
function mark(row: HTMLElement) {
  act(() => {
    fireEvent.mouseDown(row, { ctrlKey: true, button: 0 })
  })
}

describe('fleet Tabs (US-3.5)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('shows the kind of several Contexts in one table, with each Context’s state', async () => {
    await openFleet(['staging', 'prod-eu'])
    expect(tab().fleet).toEqual(['staging', 'prod-eu'])
    expect(tab().namespaces).toEqual(['payments'])
    // Rows of both Contexts, each naming its own.
    const grid = primaryGrid()
    expect(within(grid).getAllByText('prod-eu').length).toBe(rowsOf('prod-eu').length)
    expect(within(grid).getAllByText('staging').length).toBe(rowsOf('staging').length)
    // The tab bar and page title name the first member and the count of others.
    expect(screen.getAllByText('staging +1').length).toBeGreaterThan(0)
    expect(document.title).toBe('KETUI - staging +1')
    // The selection names its Context.
    await waitFor(() => expect(tab().selection.primary?.context).toBeTruthy())
  }, 20_000)

  it('the Problems view stays per Context', async () => {
    await openFleet(['staging', 'prod-eu'])
    key('!')
    await screen.findByText('Problems are shown per Context')
  }, 20_000)

  it('`:protect` protects one member, the home Context first', async () => {
    await openFleet(['staging', 'prod-eu'])
    act(() => ui.open({ type: 'command', initial: 'protect' }))
    const items = await screen.findAllByText(/^Protect /)
    expect(items.map((e) => e.textContent)).toEqual(['Protect staging', 'Protect prod-eu'])
  }, 20_000)

  it('bulk delete across Contexts: the phrase counts the protected resources', async () => {
    await openFleet(['staging', 'prod-eu'])
    const [a] = rowsOf('staging')
    const [b] = rowsOf('prod-eu')
    const ids = [a.dataset.rowUid, b.dataset.rowUid]
    mark(a)
    mark(b)
    key('d', { ctrlKey: true })
    await waitFor(() => expect(useUi.getState().dialog?.type).toBe('bulk'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByTestId('contexts-summary').textContent).toMatch(/staging.*prod-eu|prod-eu.*staging/)
    const confirm = within(dialog).getByRole('button', { name: 'Delete 2' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    const input = within(dialog).getByLabelText('Confirm bulk action')
    act(() => {
      fireEvent.change(input, { target: { value: 'delete 2' } })
    })
    expect(confirm.disabled).toBe(true)
    act(() => {
      fireEvent.change(input, { target: { value: 'delete 2 (1 protected)' } })
    })
    expect(confirm.disabled).toBe(false)
    act(() => confirm.click())
    // Each one is deleted in its own Context.
    await waitFor(() => expect(useUi.getState().dialog).toBeNull(), { timeout: 5000 })
    await waitFor(() => expect(ids.filter((id) => document.querySelector(`[data-row-uid="${id}"]`))).toEqual([]), { timeout: 8000 })
  }, 25_000)

  it('resources in a read-only Context are skipped before the dialog', async () => {
    await openFleet(['staging', 'prod-us'])
    mark(rowsOf('staging')[0])
    mark(rowsOf('prod-us')[0])
    key('d', { ctrlKey: true })
    await screen.findByText('Skipped 1 resource in read-only Contexts', {}, { timeout: 3000 })
    const d = useUi.getState().dialog
    expect(d?.type === 'bulk' && d.targets.map((t) => t.sel.context)).toEqual(['staging'])
  }, 20_000)

  it('a custom command on a Selection runs in each resource’s own Context', async () => {
    await openFleet(['staging', 'prod-eu'])
    // A Deployment name both Contexts have (earlier tests deleted some).
    const nameOf = (r: HTMLElement) => r.querySelector('.mono')?.textContent ?? ''
    const theirs = new Set(rowsOf('prod-eu').map(nameOf))
    const name = rowsOf('staging').map(nameOf).find((n) => theirs.has(n))!
    const row = (c: string) => rowsOf(c).find((r) => nameOf(r) === name)!
    mark(row('staging'))
    mark(row('prod-eu'))
    key('.')
    await screen.findByRole('listbox', { name: 'Commands' })
    key('m')
    // `flux trace` is read-only: no confirmation, one run per resource, each with its --context.
    await screen.findByText(new RegExp(`flux trace ${name} .*--context staging`), {}, { timeout: 5000 })
    await screen.findByText(new RegExp(`flux trace ${name} .*--context prod-eu`), {}, { timeout: 5000 })
    expect(useUi.getState().dialog).toBeNull()
  }, 20_000)

  it('a member removed from the kubeconfig leaves the fleet; the others stay', async () => {
    await openFleet(['staging', 'prod-eu'])
    const before = useCluster.getState().contexts
    act(() => useCluster.setState({ contexts: before.filter((c) => c.name !== 'staging') }))
    await waitFor(() => expect(tab().fleet).toBeUndefined())
    expect(tab().context).toBe('prod-eu')
    expect(screen.queryByText(/no longer exists/)).toBeNull()
    act(() => useCluster.setState({ contexts: before }))
    act(() => setTabContexts(tab().id, ['staging', 'prod-eu']))
  }, 20_000)

  it('the Context picker marks several Contexts with Space; Enter opens them as one fleet Tab', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    const before = useTabs.getState().tabs.length
    act(() => ui.open({ type: 'context', mode: 'new-tab' }))
    const input = await screen.findByPlaceholderText(/New Tab on Context/)
    const press = (k: string) => act(() => void fireEvent.keyDown(input, { key: k }))
    await waitFor(() => expect(screen.getByRole('option', { name: /staging/, selected: true })).toBeTruthy())
    press(' ')
    act(() => void fireEvent.change(input, { target: { value: 'dev-kind' } }))
    await waitFor(() => expect(screen.getByRole('option', { name: /dev-kind/, selected: true })).toBeTruthy())
    press(' ')
    expect(screen.getByText('Open 2 Contexts together')).toBeTruthy()
    press('Enter')
    await waitFor(() => expect(useTabs.getState().tabs.length).toBe(before + 1))
    expect(tab().fleet).toEqual(['staging', 'dev-kind'])
    expect(tab().namespaces.sort()).toEqual(['demo', 'payments'])
  }, 20_000)
})
