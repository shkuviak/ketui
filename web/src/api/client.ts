import { createClient, type Client, type Transport } from '@connectrpc/connect'
import { SERVICES, type ServiceName } from './services'

export const isMock = import.meta.env.VITE_MOCK === '1'

/** One client per Backend service (`services.ts`). */
export type Api = { [K in ServiceName]: Client<(typeof SERVICES)[K]> }

let current: Api | null = null

export function setTransport(t: Transport) {
  current = Object.fromEntries(Object.entries(SERVICES).map(([name, svc]) => [name, createClient(svc, t)])) as Api
}

/** The API clients. `initTransport` (or `setTransport` in tests) must have run. */
export function api(): Api {
  if (!current) throw new Error('transport not initialised')
  return current
}

export async function initTransport(): Promise<void> {
  if (isMock) {
    const { createMockTransport } = await import('./mock')
    setTransport(createMockTransport())
    return
  }
  const [{ createConnectTransport }, { muxFetch }] = await Promise.all([import('@connectrpc/connect-web'), import('./mux')])
  // Every call is tunnelled over one WebSocket: the UI keeps more server streams open than the
  // browser's 6 HTTP/1.1 connections per host (ADR 0003). muxFetch falls back to plain fetch.
  setTransport(createConnectTransport({ baseUrl: location.origin, useBinaryFormat: true, fetch: muxFetch }))
}
