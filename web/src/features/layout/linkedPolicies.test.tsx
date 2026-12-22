import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import App from '@/app/App'
import { StreamStatus_Code, WatchEventSchema, WatchEvent_Type } from '@/gen/ketui/v1/services_pb'
import { liveFeeds } from '@/store/feed'
import { newTabState, tabActions, useTabs } from '@/store/tabs'

const pane = (id: string) => document.querySelector<HTMLElement>(`[data-layout-pane="${id}"]`)!
const TIMEOUT = { timeout: 5000 }

describe('policies of a route', () => {
  beforeEach(() => {
    localStorage.clear()
    setTransport(createMockTransport())
    tabActions.hydrate([newTabState('staging', ['checkout'])], null)
    tabActions.setPrimaryKind(useTabs.getState().tabs[0].id, { group: 'gateway.networking.k8s.io', version: 'v1', kind: 'HTTPRoute' })
  })
  afterEach(cleanup)

  it('shows them next to the route list, with why they apply', async () => {
    render(<App />)
    await waitFor(() => expect(within(pane('policies')).getByText('shop-oidc')).toBeTruthy(), TIMEOUT)
    const policies = within(pane('policies'))
    expect(policies.getByText('Via')).toBeTruthy()
    expect(policies.getAllByText('this httproute')).toHaveLength(2)
    expect(policies.getByText('gateway/public')).toBeTruthy()
    expect(policies.getByText('service/web')).toBeTruthy()
    expect(policies.getByText('Overridden')).toBeTruthy()
    await waitFor(() => expect(within(pane('backends')).getByText('cart')).toBeTruthy(), TIMEOUT)
  })

  it('says what could not be listed', async () => {
    render(<App />)
    await waitFor(() => expect(within(pane('policies')).getByText('shop-oidc')).toBeTruthy(), TIMEOUT)
    const notices = ['No permission to list SecurityPolicy in checkout']
    const feed = liveFeeds().find((f) => [...f.state.items.values()].some((s) => s.ref?.name === 'shop-oidc'))!
    act(() => feed.dispatch({ type: 'event', event: create(WatchEventSchema, { type: WatchEvent_Type.STATUS, status: { code: StreamStatus_Code.OK, notices } }), now: 0 }))
    await waitFor(() => expect(screen.getByText(notices[0])).toBeTruthy(), TIMEOUT)
    expect(within(pane('policies')).getByText('shop-oidc')).toBeTruthy() // the rows stay
  })
})
