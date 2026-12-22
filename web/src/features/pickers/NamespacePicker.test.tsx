import { afterEach, beforeEach, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { ContextService } from '@/gen/ketui/v1/services_pb'
import { useCluster } from '@/store/cluster'
import { newTabState, tabActions, useTabs } from '@/store/tabs'
import { ui } from '@/store/ui'
import { NamespacePicker } from './Pickers'

beforeEach(() => {
  localStorage.clear()
  useCluster.setState({ namespaces: {} })
  const t = createMockTransport()
  setTransport({ ...t, unary: (method, ...rest) => (method.name === ContextService.method.listNamespaces.name ? new Promise(() => {}) : t.unary(method, ...rest)) })
  tabActions.hydrate([newTabState('staging', ['payments'])], null)
})
afterEach(cleanup)

it('goes to a typed namespace while the list is still loading', () => {
  render(<NamespacePicker />)
  act(() => ui.open({ type: 'namespaces' }))
  fireEvent.change(screen.getByPlaceholderText(/Namespaces of/), { target: { value: 'team-a' } })
  fireEvent.click(screen.getByText('team-a'))
  expect(useTabs.getState().tabs[0].namespaces).toEqual(['team-a'])
})
