import { openPrimaryView } from '@/features/panes/primaryNav'
import { recordAction } from '@/features/journal/record'
import { toast } from 'sonner'
import { PortForward_State, type PortForward } from '@/gen/ketui/v1/portforward_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { isPod, kindKey, sameKind, type KindId } from '@/lib/k8s'
import { copyText } from '@/lib/utils'
import type { SelRef, Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { refFromSel } from '@/features/actions/navigate'

/**
 * The port-forward list is shown as the Primary Pane content of a Tab through this pseudo-kind
 * (like the Problems view): it lives in the Tab's history and saved state, so Esc goes back.
 */
export const PORTFORWARDS: KindId = { group: 'ketui.dev', kind: 'PortForwards' }
export const PORTFORWARDS_KEY = kindKey(PORTFORWARDS)

export function isPortForwards(k: { group: string; kind: string } | undefined): boolean {
  return sameKind(k, PORTFORWARDS)
}

/** Opens the port-forward list in a Tab (pushing history). */
export function openPortForwards(tabId: string) {
  openPrimaryView(tabId, PORTFORWARDS)
}

const WORKLOADS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet'])

/** Kinds `Shift+F` applies to: Pods, Services and workloads. */
export function canPortForward(k: { group: string; kind: string } | undefined): boolean {
  if (!k) return false
  if (isPod(k)) return true
  if (k.group === '' && k.kind === 'Service') return true
  return k.group === 'apps' && WORKLOADS.has(k.kind)
}

/**
 * Default local port: the same number, or +8000 below 1024 (80 → 8080) so no privileges are
 * needed; the next one up when a running port-forward already uses it.
 */
export function suggestLocalPort(remote: number, used: ReadonlySet<number> = new Set()): number {
  let p = remote > 0 && remote < 1024 ? remote + 8000 : remote
  while (used.has(p) && p < 65535) p++
  return p
}

export function isLive(pf: PortForward): boolean {
  return pf.state === PortForward_State.ACTIVE || pf.state === PortForward_State.STARTING || pf.state === PortForward_State.RECONNECTING
}

export const STATE_LABEL: Record<PortForward_State, string> = {
  [PortForward_State.UNSPECIFIED]: 'unknown',
  [PortForward_State.STARTING]: 'starting',
  [PortForward_State.ACTIVE]: 'active',
  [PortForward_State.RECONNECTING]: 'reconnecting',
  [PortForward_State.FAILED]: 'failed',
  [PortForward_State.STOPPED]: 'stopped',
}

export function targetLabel(pf: PortForward): string {
  const k = pf.target?.kind?.kind ?? ''
  return `${k.toLowerCase()}/${pf.target?.name ?? ''}`
}

/** "8080 → 80" for a Service (service port), else "8080 → 8080". */
export function portsLabel(pf: PortForward): string {
  return `${pf.localPort} → ${pf.servicePort || pf.remotePort}`
}

/** Starts a port-forward; toasts the result. Resolves with the session, or null on error. */
export async function startPortForward(
  target: SelRef,
  remote: { port: number } | { name: string },
  localPort: number,
  confirmName: string,
): Promise<PortForward | null> {
  try {
    const pf = await api().portForwards.startPortForward({
      ref: refFromSel(target),
      remotePort: 'port' in remote ? remote.port : 0,
      remotePortName: 'name' in remote ? remote.name : '',
      localPort,
      confirmName,
    })
    toast.success(`Forwarding ${pf.address}`, {
      description: `→ ${pf.pod}:${pf.remotePort}`,
      action: { label: 'Open', onClick: () => openUrl(pf) },
    })
    recordAction(target, `Port-forwarded {} on ${pf.address} (→ ${pf.pod}:${pf.remotePort})`, `port-forward {} ${localPort || ''}:${'port' in remote ? remote.port : remote.name}`)
    return pf
  } catch (e) {
    toast.error(`Port-forward to ${target.name} failed`, { description: errorMessage(e) })
    recordAction(target, 'Port-forwarded {}', `port-forward {} ${localPort || ''}:${'port' in remote ? remote.port : remote.name}`, errorMessage(e))
    return null
  }
}

/** Stops port-forwards (bulk: several ids); one toast. */
export async function stopPortForwards(pfs: PortForward[]): Promise<void> {
  const results = await Promise.allSettled(pfs.map((pf) => api().portForwards.stopPortForward({ id: pf.id })))
  const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`${pfs[i].address}: ${errorMessage(r.reason)}`] : []))
  const ok = pfs.length - failed.length
  if (failed.length) toast.error(`Stopped ${ok} · ${failed.length} failed`, { description: failed.join('\n') })
  else toast.success(pfs.length === 1 ? `Stopped ${pfs[0].address}` : `Stopped ${ok} port-forwards`)
}

export function openUrl(pf: PortForward) {
  window.open(pf.url, '_blank', 'noopener')
}

export function copyAddress(pfs: PortForward[]) {
  const text = pfs.map((p) => p.address).join('\n')
  void copyText(text).then((ok) => (ok ? toast.success(pfs.length === 1 ? `Copied ${text}` : `Copied ${pfs.length} addresses`) : toast.error('Clipboard unavailable')))
}

/**
 * `Shift+F`: pre-flight (`CheckPortForward`), then the dialog. Refusals (read-only, RBAC, no
 * ready pod) show as a toast with the Backend's reason.
 */
export async function beginPortForward(tab: Tab, target: SelRef): Promise<void> {
  try {
    const check = await api().portForwards.checkPortForward({ ref: refFromSel(target) })
    if (!check.allowed) {
      toast.error(`Cannot port-forward to ${target.name}`, { description: check.reason || 'port-forward is not allowed' })
      return
    }
    ui.dialog({ type: 'port-forward', tabId: tab.id, target, check })
  } catch (e) {
    toast.error(`Cannot port-forward to ${target.name}`, { description: errorMessage(e) })
  }
}
