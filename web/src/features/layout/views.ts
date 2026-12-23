import type { LayoutPane } from '@/gen/ketui/v1/services_pb'
import type { Column, RelationInfo } from '@/gen/ketui/v1/types_pb'
import { hasLogs, isPod, isWorkload, kindKey, NODE, sameKind, type KindId } from '@/lib/k8s'
import type { ViewName } from './tree'

export const VIEW_LABEL: Record<ViewName, string> = {
  primary: 'Primary',
  relation: 'Relation',
  containers: 'Containers',
  logs: 'Logs',
  yaml: 'YAML',
  describe: 'Describe',
  graph: 'Graph',
  metrics: 'Metrics',
}

export const VIEW_HELP: Record<ViewName, string> = {
  primary: 'the list of the Layout’s kind',
  relation: 'a Relation table (pods, events, owned…)',
  containers: 'a pod’s containers',
  logs: 'logs of a pod, or all pods of a workload',
  yaml: 'YAML, read-only',
  describe: 'kubectl-describe-like text',
  graph: 'the Relation graph',
  metrics: 'CPU and memory over time',
}

const REL_FALLBACK: Record<string, string> = {
  pods: 'Pods',
  events: 'Events',
  owned: 'Owned',
  owner: 'Owner',
  node: 'Node',
  services: 'Services',
  configmaps: 'ConfigMaps',
  secrets: 'Secrets',
  pvcs: 'PVCs',
  pv: 'PersistentVolume',
  policies: 'Policies',
  backends: 'Backends',
  gateways: 'Gateways',
  target: 'Target',
}

/** The columns a Relation adds to its members' own (why a policy applies…). */
export function relationColumns(relations: Record<string, RelationInfo[]>, from: KindId | undefined, relation: string): Column[] | undefined {
  return from ? relations[kindKey(from)]?.find((r) => r.name === relation)?.columns : undefined
}

/** Title of a Relation: from ListRelations when known, else a readable fallback. */
export function relationTitle(relation: string, infos?: RelationInfo[]): string {
  return infos?.find((r) => r.name === relation)?.title || REL_FALLBACK[relation] || relation.charAt(0).toUpperCase() + relation.slice(1)
}

/** A Pane's title: its own `title`, else derived from its view / Relation. */
export function paneTitle(p: LayoutPane, infos?: RelationInfo[], primaryTitle = 'Primary'): string {
  if (p.title) return p.title
  if (p.view === 'primary') return primaryTitle
  if (p.view === 'relation') return relationTitle(p.relation, infos)
  return VIEW_LABEL[p.view as ViewName] ?? p.view
}

const SERVICE = { group: '', kind: 'Service' }

/** Does a selected resource fit a Pane View? (`relations`: the Relations of the resource's kind, when loaded.) */
export function fitsView(p: LayoutPane, kind: KindId, relations: Record<string, RelationInfo[]>): boolean {
  switch (p.view) {
    case 'relation': {
      const rels = relations[kindKey(kind)]
      return !rels || rels.some((r) => r.name === p.relation)
    }
    case 'containers':
      return isPod(kind)
    case 'logs':
      return hasLogs(kind) || sameKind(kind, SERVICE)
    case 'metrics':
      return isPod(kind) || isWorkload(kind) || sameKind(kind, NODE)
    default:
      return true
  }
}

/** The calm hint shown when the selected resource doesn't fit the view (user-specs §16.1). */
export function viewHint(p: LayoutPane, kind: KindId): string {
  const what = kind.kind ? kind.kind : 'this resource'
  switch (p.view) {
    case 'relation':
      return `${what} has no “${p.relation}” relation`
    case 'containers':
      return 'Containers need a pod'
    case 'logs':
      return 'Logs need a pod or workload'
    case 'metrics':
      return 'Metrics need a pod, node or workload'
    default:
      return `Nothing to show for ${what}`
  }
}
