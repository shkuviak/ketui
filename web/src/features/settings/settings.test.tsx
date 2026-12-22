import { afterEach, beforeEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '@/app/App'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { contextInfo } from '@/store/cluster'
import { tabActions, useTabs } from '@/store/tabs'

beforeEach(() => {
  localStorage.clear()
  setTransport(createMockTransport())
})
afterEach(cleanup)

const box = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name })

it('sets the accent and the protection of each Context', async () => {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().tabs).toHaveLength(1), { timeout: 5000 })
  tabActions.setContext(useTabs.getState().tabs[0].id, 'prod-eu', ['payments'])
  window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true, cancelable: true }))
  await screen.findByRole('dialog', { name: 'Settings' })

  // An accent colours the whole page of the active Tab, and leaves the protection alone.
  fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Accent of prod-eu' })).getByRole('radio', { name: 'teal' }))
  await waitFor(() => expect(document.documentElement.dataset.accent).toBe('teal'))
  expect(contextInfo('prod-eu')?.protected).toBe(true)

  // Read-only on, then off: back to what it was.
  fireEvent.click(box('staging is read-only'))
  await waitFor(() => expect(box('staging is read-only').checked).toBe(true))
  expect(box('Confirm changes in staging').disabled).toBe(true)
  fireEvent.click(box('staging is read-only'))
  await waitFor(() => expect(box('staging is read-only').checked).toBe(false))
  expect(contextInfo('staging')?.protected).toBe(false)

  // The name pattern: refused when invalid; empty protects nothing by name.
  const pattern = () => screen.getByLabelText('Confirm changes when the name matches')
  fireEvent.change(pattern(), { target: { value: '(' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByRole('alert')
  expect(contextInfo('prod-eu')?.protected).toBe(true)
  fireEvent.change(pattern(), { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(box('Confirm changes in prod-eu').checked).toBe(false))
}, 20_000)
