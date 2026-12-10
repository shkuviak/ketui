import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { POD } from '@/lib/k8s'
import { tabActions, useTabs, type DockPaneOf } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'

// xterm needs a canvas, which jsdom lacks: the toolbar and the dock state are what is tested here.
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options = {}
    textarea = null
    loadAddon() {}
    open() {}
    write() {}
    focus() {}
    blur() {}
    dispose() {}
    getSelection() {
      return ''
    }
    paste() {}
    attachCustomKeyEventHandler() {}
    onData() {
      return { dispose() {} }
    }
    onResize() {
      return { dispose() {} }
    }
  },
}))

const NODE = { group: '', version: 'v1', kind: 'Node' }
const tab = () => useTabs.getState().tabs[0]
const execPane = () => tab().dock.panes.find((p): p is DockPaneOf<'debug'> => p.type === 'debug')

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

async function start() {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
  if (tab().context !== 'staging') act(() => tabActions.setContext(tab().id, 'staging', ['payments']))
}

async function openDialog() {
  key('b')
  await waitFor(() => expect(useUi.getState().dialog?.type).toBe('debug'))
  return screen.findByRole('dialog')
}

describe('Debug containers (US-9.3)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
    for (const p of tab()?.dock.panes ?? []) act(() => tabActions.closeDock(tab().id, p.id))
  })

  it('`b` on a Pod adds an ephemeral container sharing the chosen container, and attaches to it', async () => {
    await start()
    act(() => tabActions.setPrimaryKind(tab().id, POD))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    const pod = tab().selection.primary!
    const dialog = await openDialog()
    expect(within(dialog).getByText(`Debug ${pod.name}`)).toBeTruthy()
    const targets = within(dialog).getByRole('radiogroup', { name: 'Target container' })
    // The first container is preselected; "none" is offered too.
    expect(within(targets).getAllByRole('radio')[0].getAttribute('aria-checked')).toBe('true')
    within(targets).getByRole('radio', { name: 'none' })
    fireEvent.change(within(dialog).getByLabelText('Debug image'), { target: { value: 'nicolaka/netshoot' } })
    act(() => within(dialog).getByRole('button', { name: 'Debug' }).click())
    expect(useUi.getState().dialog).toBeNull()

    await waitFor(() => expect(execPane()).toBeTruthy(), { timeout: 5000 })
    const p = execPane()!
    expect(p.target.name).toBe(pod.name)
    expect(p.opts.container).toMatch(/^debugger-[a-z0-9]{5}$/)
    expect(p.opts.debug).toEqual({ image: 'nicolaka/netshoot', of: `pod/${pod.name}`, throwaway: false })
    expect((await screen.findByTestId('terminal-target')).textContent).toBe(`pod/${pod.name}`)
    // The image is remembered for the next session.
    expect(localStorage.getItem('ketui.debugImage')).toBe('nicolaka/netshoot')
  }, 20_000)

  it('`b` on a Node starts a throwaway pod in the chosen namespace', async () => {
    await start()
    act(() => tabActions.setPrimaryKind(tab().id, NODE, { select: { context: tab().context, uid: '', name: 'staging-pool-a-7x2k', namespace: '', kind: NODE } }))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    const dialog = await openDialog()
    const ns = within(dialog).getByLabelText('Debug pod namespace') as HTMLInputElement
    expect(ns.value).toBe('payments')
    fireEvent.change(ns, { target: { value: 'kube-system' } })
    act(() => within(dialog).getByRole('checkbox', { name: /Privileged/ }).click())
    act(() => within(dialog).getByRole('button', { name: 'Debug' }).click())

    await waitFor(() => expect(execPane()).toBeTruthy(), { timeout: 5000 })
    const p = execPane()!
    expect(p.target.kind.kind).toBe('Pod')
    expect(p.target.namespace).toBe('kube-system')
    expect(p.target.name).toMatch(/^node-debugger-staging-pool-a-7x2k-[a-z0-9]{5}$/)
    expect(p.opts).toMatchObject({ container: 'debugger', debug: { of: 'node/staging-pool-a-7x2k', throwaway: true } })
    await screen.findByText('throwaway pod')
  }, 20_000)

  it('a container that cannot start shows its reason and opens nothing', async () => {
    await start()
    act(() => tabActions.setPrimaryKind(tab().id, NODE, { select: { context: tab().context, uid: '', name: 'staging-pool-a-7x2k', namespace: '', kind: NODE } }))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    const dialog = await openDialog()
    fireEvent.change(within(dialog).getByLabelText('Debug image'), { target: { value: 'bad/image' } })
    act(() => within(dialog).getByRole('button', { name: 'Debug' }).click())
    await screen.findByText('Debug node/staging-pool-a-7x2k failed', {}, { timeout: 5000 })
    await screen.findByText(/ErrImagePull/)
    expect(execPane()).toBeUndefined()
  }, 20_000)
})
