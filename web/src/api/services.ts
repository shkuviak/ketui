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
import { DiagnosticsService } from '@/gen/ketui/v1/diagnostics_pb'

/**
 * Every Backend service the web Frontend calls, by the name `api()` gives it. Adding one here
 * gives it a client (`client.ts`) and makes the mock transport (`mock/index.ts`) fail to compile
 * until it implements it.
 */
export const SERVICES = {
  system: SystemService,
  contexts: ContextService,
  resources: ResourceService,
  logs: LogService,
  metrics: MetricsService,
  state: StateService,
  portForwards: PortForwardService,
  commands: CommandService,
  nodes: NodeService,
  cronJobs: CronJobService,
  debug: DebugService,
  urls: URLService,
  diagnostics: DiagnosticsService,
} as const

export type ServiceName = keyof typeof SERVICES
