import { create } from '@bufbuild/protobuf'
import { Health, KindRefSchema, ResourceRefSchema } from '@/gen/ketui/v1/types_pb'
import type { Kind, KindRef, ResourceRef, Summary } from '@/gen/ketui/v1/types_pb'

/** Plain, serialisable kind reference (what we persist in ui_state_json). */
export interface KindId {
  group: string
  version?: string
  kind: string
}

export function kindKey(k: { group: string; kind: string } | undefined): string {
  if (!k) return ''
  return `${k.group}/${k.kind}`
}

export function sameKind(a: { group: string; kind: string } | undefined, b: { group: string; kind: string } | undefined) {
  return !!a && !!b && a.group === b.group && a.kind === b.kind
}

export function toKindRef(k: KindId): KindRef {
  return create(KindRefSchema, { group: k.group, version: k.version ?? '', kind: k.kind })
}

export function toKindId(k: { group: string; version?: string; kind: string }): KindId {
  return { group: k.group, version: k.version || undefined, kind: k.kind }
}

export function makeRef(context: string, kind: KindId, namespace: string, name: string, uid = ''): ResourceRef {
  return create(ResourceRefSchema, { context, kind: toKindRef(kind), namespace, name, uid })
}

/**
 * The one identity of a resource across the app: its Context plus its uid (or `ns/name` when it
 * has none). Feeds, table rows, the Selection and cursor rows are all keyed by it, so resources
 * of several Contexts can share a table (fleet Tabs).
 */
export function resourceKey(r: { context: string; uid: string; namespace: string; name: string } | undefined): string {
  if (!r) return ''
  return `${r.context}|${r.uid || `${r.namespace}/${r.name}`}`
}

/** `resourceKey` of a Summary's ref. */
export function summaryKey(s: Summary): string {
  return resourceKey(s.ref)
}

export function refOf(s: Summary): ResourceRef {
  return s.ref ?? create(ResourceRefSchema, {})
}

export function refId(r: ResourceRef | undefined): string {
  if (!r) return ''
  return `${r.context}|${kindKey(r.kind)}|${r.namespace}|${r.name}`
}

export const POD: KindId = { group: '', version: 'v1', kind: 'Pod' }
export const EVENT: KindId = { group: '', version: 'v1', kind: 'Event' }
export const NODE: KindId = { group: '', version: 'v1', kind: 'Node' }
export const NAMESPACE: KindId = { group: '', version: 'v1', kind: 'Namespace' }
export const DEPLOYMENT: KindId = { group: 'apps', version: 'v1', kind: 'Deployment' }

const workloadKinds = new Set(['apps/Deployment', 'apps/StatefulSet', 'apps/DaemonSet', 'apps/ReplicaSet', 'batch/Job', 'batch/CronJob'])

/** Nodes can be cordoned, uncordoned and drained (user-specs §7.9). */
export function isNode(k: { group: string; kind: string } | undefined) {
  return !!k && k.group === '' && k.kind === 'Node'
}

export function isSecret(k: { group: string; kind: string } | undefined) {
  return !!k && k.group === '' && k.kind === 'Secret'
}

/** An Ingress or a Gateway API HTTPRoute: `o` opens the URLs it serves (user-specs US-7.13). */
export function servesUrls(k: { group: string; kind: string } | undefined) {
  return (!!k && k.group === 'networking.k8s.io' && k.kind === 'Ingress') || (!!k && k.group === 'gateway.networking.k8s.io' && k.kind === 'HTTPRoute')
}

export function isCronJob(k: { group: string; kind: string } | undefined) {
  return !!k && k.group === 'batch' && k.kind === 'CronJob'
}

export function isPod(k: { group: string; kind: string } | undefined) {
  return kindKey(k) === '/Pod'
}
export function isWorkload(k: { group: string; kind: string } | undefined) {
  return workloadKinds.has(kindKey(k))
}
export function isScalable(k: { group: string; kind: string } | undefined) {
  const key = kindKey(k)
  return key === 'apps/Deployment' || key === 'apps/StatefulSet' || key === 'apps/ReplicaSet'
}
export function isRestartable(k: { group: string; kind: string } | undefined) {
  const key = kindKey(k)
  return key === 'apps/Deployment' || key === 'apps/StatefulSet' || key === 'apps/DaemonSet'
}
/** Kinds whose pods have logs (pods themselves and anything that owns pods). */
export function hasLogs(k: { group: string; kind: string } | undefined) {
  return isPod(k) || isWorkload(k)
}

export type HealthName = 'ok' | 'progressing' | 'warning' | 'error' | 'unknown'

export function healthName(h: Health | undefined): HealthName {
  switch (h) {
    case Health.OK:
      return 'ok'
    case Health.PROGRESSING:
      return 'progressing'
    case Health.WARNING:
      return 'warning'
    case Health.ERROR:
      return 'error'
    default:
      return 'unknown'
  }
}

export const healthRank: Record<HealthName, number> = { error: 0, warning: 1, progressing: 2, unknown: 3, ok: 4 }

export function findKind(kinds: Kind[], q: string): Kind | undefined {
  const s = q.toLowerCase()
  return (
    kinds.find((k) => k.resource === s || k.kind.toLowerCase() === s || k.shortNames.includes(s)) ??
    kinds.find((k) => k.resource.replace(/s$/, '') === s || `${k.resource}.${k.group}` === s) ??
    kinds.find((k) => k.resource.startsWith(s))
  )
}

export function kindLabel(k: KindId | KindRef | undefined, plural = true): string {
  if (!k) return ''
  if (!plural) return k.kind
  const kind = k.kind
  if (/[^aeiou]y$/i.test(kind)) return kind.slice(0, -1) + 'ies'
  if (/(s|x|ch|sh)$/i.test(kind)) return kind + 'es'
  return kind + 's'
}

/** Short name used in the status bar and kubectl refs: deploy/api. */
export function shortKind(kinds: Kind[], k: { group: string; kind: string } | undefined): string {
  if (!k) return ''
  const found = kinds.find((x) => x.group === k.group && x.kind === k.kind)
  return found?.shortNames[0] ?? found?.resource ?? k.kind.toLowerCase()
}

export function kubectlRef(kinds: Kind[], r: ResourceRef): string {
  const found = kinds.find((x) => x.group === r.kind?.group && x.kind === r.kind?.kind)
  const res = found ? (found.group ? `${found.resource}.${found.group}` : found.resource) : (r.kind?.kind.toLowerCase() ?? '')
  const ns = r.namespace ? ` -n ${r.namespace}` : ''
  return `kubectl --context ${r.context}${ns} get ${res}/${r.name}`
}

// ---------- quantities ----------

export function formatCpu(millis: number): string {
  if (millis >= 10000) return `${(millis / 1000).toFixed(0)}`
  if (millis >= 1000) return `${(millis / 1000).toFixed(1)}`
  return `${Math.round(millis)}m`
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'Ki', 'Mi', 'Gi', 'Ti']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)}${units[i]}`
}

/** Parses a k8s quantity string ("250m", "1.5Gi", "2") to a number for sorting. */
export function parseQuantity(q: string): number {
  const m = /^([+-]?[0-9.]+)([a-zA-Z]*)$/.exec(q.trim())
  if (!m) return Number.NaN
  const n = parseFloat(m[1])
  const suffixes: Record<string, number> = {
    '': 1,
    m: 1e-3,
    k: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
    Ki: 1024,
    Mi: 1024 ** 2,
    Gi: 1024 ** 3,
    Ti: 1024 ** 4,
  }
  return n * (suffixes[m[2]] ?? 1)
}

export function matchLabelSelector(labels: Record<string, string>, selector: string): boolean {
  const parts = selector
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  for (const p of parts) {
    const neq = p.split('!=')
    if (neq.length === 2) {
      if (labels[neq[0].trim()] === neq[1].trim()) return false
      continue
    }
    const eq = p.split(/==?/)
    if (eq.length === 2) {
      const want = eq[1].trim()
      const key = eq[0].trim()
      const have = labels[key]
      if (have === undefined) return false
      if (want && have !== want) return false
      continue
    }
    if (p.startsWith('!')) {
      if (p.slice(1) in labels) return false
      continue
    }
    if (!(p in labels)) return false
  }
  return true
}
