import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import { findSummaryInFeeds } from '@/store/feed'
import App from '@/app/App'

const CRONJOB = { group: 'batch', version: 'v1', kind: 'CronJob' }
const tab = () => useTabs.getState().tabs[0]

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

const suspended = () => findSummaryInFeeds(tab().selection.primary)?.fields['suspend']

async function openCronJob(context: string, name: string) {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
  if (tab().context !== context) act(() => tabActions.setContext(tab().id, context, ['payments']))
  act(() => tabActions.setPrimaryKind(tab().id, CRONJOB, { select: { context: tab().context, uid: '', name, namespace: 'payments', kind: CRONJOB } }))
  await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
  await waitFor(() => expect(suspended()).toBe('false'), { timeout: 5000 })
}

describe('CronJobs: run now, suspend, resume (US-7.11)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('`t` creates a Job without a dialog; the toast opens its logs', async () => {
    await openCronJob('staging', 'reconcile')
    key('t')
    expect(useUi.getState().dialog).toBeNull()
    const toast = await screen.findByText(/^Started job\/reconcile-manual-[a-z0-9]{5}$/, {}, { timeout: 3000 })
    const job = toast.textContent!.replace('Started job/', '')
    const logs = within(toast.closest('[data-sonner-toast]') as HTMLElement).getByRole('button', { name: 'Logs' })
    act(() => logs.click())
    await waitFor(() => {
      const p = tab().dock.panes.find((x) => x.type === 'logs')
      expect(p?.target.name).toBe(job)
      expect(p?.target.kind.kind).toBe('Job')
    })
  }, 20_000)

  it('`u` suspends, `u` again resumes', async () => {
    await openCronJob('staging', 'reconcile')
    key('u')
    await waitFor(() => expect(suspended()).toBe('true'), { timeout: 5000 })
    expect(useUi.getState().dialog).toBeNull()
    await screen.findByText('Suspended reconcile', {}, { timeout: 3000 })
    key('u')
    await waitFor(() => expect(suspended()).toBe('false'), { timeout: 5000 })
  }, 20_000)

  it('in a Protected Context, run now asks for the name', async () => {
    await openCronJob('prod-eu', 'reconcile')
    key('t')
    await waitFor(() => expect(useUi.getState().dialog?.type).toBe('confirm-name'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getAllByText('Confirm run').length).toBeGreaterThan(0)
  }, 20_000)
})
