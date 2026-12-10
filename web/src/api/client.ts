import { createClient, type Client, type Transport } from '@connectrpc/connect'
import {
  ContextService,
  LogService,
  MetricsService,
  ResourceService,
  StateService,
  SystemService,
} from '@/gen/ketui/v1/services_pb'
import { PortForwardService } from '@/gen/ketui/v1/portforward_pb'
import { CommandService } from '@/gen/ketui/v1/commands_pb'
import { NodeService } from '@/gen/ketui/v1/nodes_pb'
import { CronJobService } from '@/gen/ketui/v1/cronjobs_pb'
import { DebugService } from '@/gen/ketui/v1/debug_pb'
import { URLService } from '@/gen/ketui/v1/urls_pb'

export const isMock = import.meta.env.VITE_MOCK === '1'

export interface Api {
  system: Client<typeof SystemService>
  contexts: Client<typeof ContextService>
  resources: Client<typeof ResourceService>
  logs: Client<typeof LogService>
  metrics: Client<typeof MetricsService>
  state: Client<typeof StateService>
  portForwards: Client<typeof PortForwardService>
  commands: Client<typeof CommandService>
  nodes: Client<typeof NodeService>
  cronJobs: Client<typeof CronJobService>
  debug: Client<typeof DebugService>
  urls: Client<typeof URLService>
}

let current: Api | null = null

export function setTransport(t: Transport) {
  current = {
    system: createClient(SystemService, t),
    contexts: createClient(ContextService, t),
    resources: createClient(ResourceService, t),
    logs: createClient(LogService, t),
    metrics: createClient(MetricsService, t),
    state: createClient(StateService, t),
    portForwards: createClient(PortForwardService, t),
    commands: createClient(CommandService, t),
    nodes: createClient(NodeService, t),
    cronJobs: createClient(CronJobService, t),
    debug: createClient(DebugService, t),
    urls: createClient(URLService, t),
  }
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
