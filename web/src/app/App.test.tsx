import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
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
    await waitFor(() => expect(document.title).toBe('KETUI - staging'))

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

describe('Layout edit mode by keyboard', () => {
  it('splits, sets the view to logs, keeps it, saves it as a preset and cycles presets with Alt+L', async () => {
    const { resetUserLayouts } = await import('@/api/mock/layouts')
    const { useCluster } = await import('@/store/cluster')
    const { leaves } = await import('@/features/layout/tree')
    resetUserLayouts()
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    const { tabActions } = await import('@/store/tabs')
    const tab = () => useTabs.getState().tabs[0]
    act(() => tabActions.setContext(tab().id, 'staging', ['payments']))
    act(() => tabActions.setPrimaryKind(tab().id, { group: 'apps', version: 'v1', kind: 'Deployment' }))
    await waitFor(() => expect(useCluster.getState().layouts.length).toBeGreaterThan(5), { timeout: 5000 })
    await waitFor(() => expect(tab().selection.primary).toBeDefined(), { timeout: 5000 })
    await waitFor(() => expect(screen.getAllByText('overview').length).toBeGreaterThan(0))

    // Ctrl+L enters edit mode on the Primary Pane.
    key('l', { ctrlKey: true })
    await waitFor(() => expect(tab().edit).not.toBeNull())
    expect(tab().edit!.focus).toBe('main')
    expect(screen.getByText('Editing layout')).toBeInTheDocument()

    // | splits to the right; the new Pane asks for its view.
    key('|')
    await waitFor(() => expect(tab().edit!.picker).toEqual({ type: 'view', fresh: true }))
    const input = await screen.findByPlaceholderText('View for the new Pane…')
    fireEvent.change(input, { target: { value: 'logs' } })
    await waitFor(() => expect(within(screen.getByRole('dialog', { name: 'Choose the Pane View' })).getAllByRole('option')[0]).toHaveTextContent('Logs'))
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(tab().edit!.picker).toBeNull())
    expect(leaves(tab().edit!.root).map((p) => `${p.id}:${p.view}`)).toEqual(['main:primary', 'logs:logs', 'pods:relation', 'events:relation'])
    expect(tab().edit!.focus).toBe('logs')

    // Enter keeps the change for this Tab: a draft, shown as "modified".
    key('Enter')
    await waitFor(() => expect(tab().edit).toBeNull())
    expect(tab().drafts['apps/Deployment'].preset).toBe('overview')
    expect(screen.getByLabelText('modified')).toBeInTheDocument()

    // Save as new preset from the Command Bar's Layout menu.
    key('k', { ctrlKey: true })
    const bar = await screen.findByPlaceholderText(/Kinds, resources/)
    // The "Save as new preset…" entry reopens the bar pre-filled and focused (regression: the
    // query used to stay ":layout" and the typed name went nowhere).
    fireEvent.change(bar, { target: { value: ':layout' } })
    fireEvent.click(await within(screen.getByRole('dialog')).findByText('Save as new preset…'))
    await waitFor(() => expect((screen.getByPlaceholderText(/Kinds, resources/) as HTMLInputElement).value).toBe(':layout save-as '))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByPlaceholderText(/Kinds, resources/)))
    fireEvent.change(bar, { target: { value: ':layout save-as mine' } })
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('Save as new preset “mine”')).toBeInTheDocument())
    fireEvent.keyDown(bar, { key: 'Enter' })
    await waitFor(() => expect(tab().presets['apps/Deployment']).toBe('mine'), { timeout: 5000 })
    expect(tab().drafts['apps/Deployment']).toBeUndefined()
    await waitFor(() => expect(useCluster.getState().layouts.find((l) => l.kind?.kind === 'Deployment')!.presets.map((p) => p.name)).toEqual(['overview', 'debug', 'mine']))

    // Alt+L cycles: mine → overview → debug.
    key('l', { altKey: true, code: 'KeyL' })
    await waitFor(() => expect(tab().presets['apps/Deployment']).toBe('overview'))
    key('l', { altKey: true, code: 'KeyL' })
    await waitFor(() => expect(tab().presets['apps/Deployment']).toBe('debug'))
    await waitFor(() => expect(screen.getAllByText('debug').length).toBeGreaterThan(0))
    resetUserLayouts()
  }, 20000)
})

describe('Tabs by keyboard', () => {
  it('Alt+D duplicates the Tab, once per press; Alt+T opens the Context picker with no Tab left', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    const before = useTabs.getState().tabs.length
    key('d', { altKey: true, code: 'KeyD' })
    key('d', { altKey: true, code: 'KeyD', repeat: true })
    expect(useTabs.getState().tabs).toHaveLength(before + 1)

    for (let i = 0; i <= before; i++) key('w', { altKey: true, code: 'KeyW' })
    expect(useTabs.getState().tabs).toHaveLength(0)
    expect(screen.getByText('No Tabs open')).toBeInTheDocument()

    key('d', { altKey: true, code: 'KeyD' })
    expect(useTabs.getState().tabs).toHaveLength(0)
    key('t', { altKey: true, code: 'KeyT' })
    const input = await screen.findByPlaceholderText(/New Tab on Context/)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(useTabs.getState().tabs.map((t) => t.context)).toEqual(['staging']))
  }, 20000)
})

describe('With no Tab open', () => {
  beforeEach(async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    act(() => useTabs.setState({ tabs: [], activeId: null }))
  })

  it('? opens the help', async () => {
    key('?')
    await waitFor(() => expect(screen.getAllByText('Keyboard shortcuts').length).toBeGreaterThan(0))
  })

  it('the Command Bar opens a Tab on a Context, and offers only commands that need no Tab', async () => {
    key('k', { ctrlKey: true })
    const input = await screen.findByPlaceholderText(/Kinds, resources/)
    const bar = within(screen.getByRole('dialog'))
    expect(bar.getByText('New Tab')).toBeInTheDocument()
    expect(bar.queryByText('Close Tab')).toBeNull()
    fireEvent.change(input, { target: { value: 'ctx prod-eu' } })
    await waitFor(() => expect(bar.getAllByRole('option')[0]).toHaveTextContent('prod-eu'))
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(useTabs.getState().tabs.map((t) => t.context)).toEqual(['prod-eu']))
  })
})
