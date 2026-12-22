import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { Transport } from '@connectrpc/connect'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { ResourceService } from '@/gen/ketui/v1/services_pb'
import App from '@/app/App'
import { can, Capability } from '@/store/capabilities'
import { useCluster } from '@/store/cluster'
import { tabActions, useTabs } from '@/store/tabs'

/** The mock Backend with a discovery that never answers. */
function withoutDiscovery(t: Transport): Transport {
  return {
    ...t,
    unary: (method, ...rest) => (method.name === ResourceService.method.listKinds.name ? new Promise(() => {}) : t.unary(method, ...rest)),
  }
}

const rows = () => document.querySelectorAll('[data-pane$=":primary"] [data-row-uid]')

describe('startup while discovery is still running', () => {
  beforeEach(() => {
    localStorage.clear()
    setTransport(withoutDiscovery(createMockTransport()))
  })
  afterEach(cleanup)

  it('shows the rows, columns and actions of a built-in kind and of a custom one', async () => {
    render(<App />)
    await waitFor(() => expect(rows().length).toBeGreaterThan(0), { timeout: 5000 })
    const { context } = useTabs.getState().tabs[0]
    expect(useCluster.getState().kinds[context]).toBeUndefined()
    expect(screen.getAllByText('Restarts').length).toBeGreaterThan(0)
    expect(can({ context, kind: { group: '', kind: 'Pod' } }, Capability.EXEC)).toBe(true)

    act(() => tabActions.setPrimaryKind(useTabs.getState().tabs[0].id, { group: 'cert-manager.io', version: 'v1', kind: 'Certificate' }))
    await waitFor(() => expect(rows().length).toBeGreaterThan(0), { timeout: 5000 })
    expect(screen.getAllByText('Secret').length).toBeGreaterThan(0)
  }, 20_000)
})
