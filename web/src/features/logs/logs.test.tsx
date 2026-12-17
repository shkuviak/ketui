import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SummarySchema } from '@/gen/ketui/v1/types_pb'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { POD } from '@/lib/k8s'
import { liveFeeds } from '@/store/feed'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import { selFromSummary } from '@/features/actions/navigate'
import { troubledContainer } from '@/features/actions/defs/logs'
import App from '@/app/App'

const tab = () => useTabs.getState().tabs[0]

describe('troubledContainer', () => {
  const pod = (containers: Array<{ name: string; state: string; ready?: boolean; restarts?: number; init?: boolean }>) =>
    create(SummarySchema, { detail: { case: 'pod', value: { containers: containers.map((c) => ({ ready: true, restarts: 0, ...c })) } } })
  it('picks the crashing container, else a not-ready one that restarted, else the default', () => {
    expect(troubledContainer(pod([{ name: 'app', state: 'running' }, { name: 'sidecar', state: 'waiting:CrashLoopBackOff', ready: false, restarts: 7 }]))).toBe('sidecar')
    expect(troubledContainer(pod([{ name: 'app', state: 'running' }, { name: 'proxy', state: 'running', ready: false, restarts: 2 }]))).toBe('proxy')
    expect(troubledContainer(pod([{ name: 'app', state: 'running' }, { name: 'proxy', state: 'running' }]))).toBe('')
    // One container: the default already is it.
    expect(troubledContainer(pod([{ name: 'app', state: 'waiting:CrashLoopBackOff' }]))).toBe('')
    // Init containers and a container still starting are not trouble.
    expect(troubledContainer(pod([{ name: 'init', state: 'terminated:Error', init: true }, { name: 'a', state: 'waiting:ContainerCreating' }, { name: 'b', state: 'running' }]))).toBe('')
  })
})

describe('Logs Pane (US-8.2, US-8.7)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
    for (const p of tab()?.dock.panes ?? []) act(() => tabActions.closeDock(tab().id, p.id))
  })

  it('a restarted container hints at the previous instance; filter mode shows only matching lines; `s` range', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    act(() => tabActions.setContext(tab().id, 'staging', []))
    act(() => tabActions.setPrimaryKind(tab().id, POD))
    const crashing = () =>
      liveFeeds()
        .flatMap((f) => [...f.state.items.values()])
        .find((s) => s.detail.case === 'pod' && s.detail.value.containers.some((c) => c.restarts > 0))
    await waitFor(() => expect(crashing()).toBeTruthy(), { timeout: 5000 })
    act(() => tabActions.openDock(tab().id, { type: 'logs', target: selFromSummary(crashing()!), opts: { container: '' } }))

    await screen.findByTestId('restart-hint', {}, { timeout: 5000 })
    await waitFor(() => expect(screen.getByText(/^\s*\d[\d,]* lines/)).toBeTruthy(), { timeout: 5000 })

    act(() => screen.getByRole('button', { name: 'Search' }).click())
    const input = screen.getByPlaceholderText('Search logs…')
    act(() => void fireEvent.change(input, { target: { value: 'GET' } }))
    // ↵ keeps the query and hands the keys back to the lines, so ⇧F works.
    act(() => void fireEvent.keyDown(input, { key: 'Enter' }))
    expect(document.activeElement).not.toBe(input)
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', shiftKey: true, bubbles: true, cancelable: true })))
    expect(screen.getByRole('button', { name: 'Only matches' }).getAttribute('aria-pressed')).toBe('true')
    expect((screen.getByPlaceholderText('Search logs…') as HTMLInputElement).value).toBe('GET')
    await waitFor(() => expect(screen.getByText(/\d[\d,]* of \d[\d,]*/)).toBeTruthy(), { timeout: 5000 })

    expect(screen.getByTestId('log-range').textContent).toBe('last 500')
    act(() => screen.getByTestId('log-range').click())
    expect(screen.getByTestId('log-range').textContent).toBe('last 5m')
  }, 20_000)
})
