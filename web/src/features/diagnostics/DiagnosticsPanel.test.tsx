import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { addMockLog, beginMockTask, resetDiagnostics } from '@/api/mock/diagnostics'
import { LogEntry_Level } from '@/gen/ketui/v1/diagnostics_pb'
import { useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'

beforeAll(() => {
  localStorage.clear()
  setTransport(createMockTransport())
})
beforeEach(() => resetDiagnostics())
afterEach(() => {
  cleanup()
  useUi.setState({ overlay: null, dialog: null, diagnostics: false })
})

/** `:diag` in the Command Bar: opens the panel, or closes it. */
async function diag() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  const input = await screen.findByPlaceholderText(/Kinds, resources/)
  fireEvent.change(input, { target: { value: ':diag' } })
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('Diagnostics: ongoing tasks and Backend logs')).toBeTruthy())
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(useUi.getState().overlay).toBeNull())
}

async function openApp() {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
}

describe('Diagnostics panel', () => {
  it(':diag shows the ongoing tasks, then what they became', async () => {
    const endPods = beginMockTask('staging', 'Fetch pods', { agoMs: 8000 })
    await openApp()
    expect(screen.queryByTestId('diagnostics')).toBeNull()
    act(() => void beginMockTask('staging', 'Fetch nodes'))
    await diag()
    const panel = await screen.findByTestId('diagnostics')
    const ongoing = within(panel).getByRole('list', { name: 'Ongoing tasks' })
    await waitFor(() => expect(within(ongoing).getAllByRole('listitem')).toHaveLength(2), { timeout: 5000 })
    const [pods, nodes] = within(ongoing).getAllByRole('listitem')
    expect(pods).toHaveTextContent('Fetch pods')
    expect(pods).toHaveAttribute('data-pace', 'slow')
    expect(nodes).toHaveAttribute('data-pace', 'ok')

    act(() => endPods('503 Service Unavailable'))
    const finished = await within(panel).findByRole('list', { name: 'Finished tasks' }, { timeout: 5000 })
    expect(finished).toHaveTextContent('Fetch pods')
    expect(finished).toHaveTextContent('503 Service Unavailable')

    await diag()
    await waitFor(() => expect(screen.queryByTestId('diagnostics')).toBeNull())
  }, 20000)

  it('the status bar counts the slow tasks, and opens the panel', async () => {
    const end = beginMockTask('staging', 'Fetch pods', { agoMs: 8000 })
    await openApp()
    fireEvent.click(await screen.findByRole('button', { name: /^1 slow task/ }, { timeout: 5000 }))
    expect(await screen.findByTestId('diagnostics')).toBeTruthy()
    act(() => end())
    await waitFor(() => expect(screen.queryByRole('button', { name: /slow task/ })).toBeNull(), { timeout: 5000 })
  }, 20000)

  it('shows the Backend logs as they come, and filters them', async () => {
    addMockLog(LogEntry_Level.INFO, 'kinds discovered', { context: 'staging' })
    await openApp()
    await diag()
    const log = await screen.findByRole('log', { name: 'Backend logs' })
    await waitFor(() => expect(log).toHaveTextContent('kinds discovered context=staging'), { timeout: 5000 })
    act(() => addMockLog(LogEntry_Level.WARN, 'watch failed'))
    await waitFor(() => expect(log).toHaveTextContent('watch failed'), { timeout: 5000 })

    fireEvent.change(screen.getByRole('textbox', { name: 'Filter the Backend logs' }), { target: { value: 'staging' } })
    expect(log).not.toHaveTextContent('watch failed')
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter the Backend logs' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Warnings' }))
    expect(log).toHaveTextContent('watch failed')
    expect(log).not.toHaveTextContent('kinds discovered')
  }, 20000)
})
