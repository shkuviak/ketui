import { toast } from 'sonner'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { hasLogs, isPod, isRestartable, isScalable, kubectlRef, type KindId } from '@/lib/k8s'
import { copyText } from '@/lib/utils'
import { useCluster } from '@/store/cluster'
import { tabActions, type DockKind, type SelRef, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { refFromSel, selFromSummary } from './navigate'
import { ensureWritable, protectionOf } from './protection'

export type ActionId = 'yaml' | 'describe' | 'edit' | 'logs' | 'shell' | 'shell-choose' | 'scale' | 'restart' | 'delete' | 'graph' | 'copy-name' | 'copy-ref'

export interface ActionDef {
  id: ActionId
  keys: string[]
  label: string
  /** Mutating actions are hidden in read-only Contexts (US-12.3). */
  mutating: boolean
  applies: (k: KindId) => boolean
}

const all = () => true

/** Per-kind actions (user-specs §7). Key `s` is Shell on pods and Scale on scalable kinds. */
export const ACTIONS: ActionDef[] = [
  { id: 'yaml', keys: ['y'], label: 'View YAML', mutating: false, applies: all },
  { id: 'describe', keys: ['d'], label: 'Describe', mutating: false, applies: all },
  { id: 'edit', keys: ['e'], label: 'Edit YAML', mutating: true, applies: all },
  { id: 'logs', keys: ['l'], label: 'Logs', mutating: false, applies: hasLogs },
  { id: 'shell', keys: ['s'], label: 'Shell', mutating: true, applies: isPod },
  { id: 'shell-choose', keys: ['S'], label: 'Shell (choose container / command)', mutating: true, applies: isPod },
  { id: 'scale', keys: ['s'], label: 'Scale', mutating: true, applies: isScalable },
  { id: 'restart', keys: ['r'], label: 'Rollout restart', mutating: true, applies: isRestartable },
  { id: 'delete', keys: ['ctrl+d'], label: 'Delete', mutating: true, applies: all },
  { id: 'graph', keys: ['g'], label: 'Toggle Graph', mutating: false, applies: all },
  { id: 'copy-name', keys: ['c'], label: 'Copy name', mutating: false, applies: all },
  { id: 'copy-ref', keys: ['C'], label: 'Copy kubectl reference', mutating: false, applies: all },
]

export function actionsFor(kind: KindId | undefined, readOnly: boolean): ActionDef[] {
  if (!kind) return []
  return ACTIONS.filter((a) => a.applies(kind) && !(readOnly && a.mutating))
}

function openDock(tab: Tab, type: DockKind, target: SelRef, opts = {}) {
  tabActions.openDock(tab.id, { type, target, opts })
}

/** Runs an action on a resource of a Tab. `summary` gives access to details (containers, replicas). */
export function runAction(id: ActionId, tab: Tab, summary: Summary) {
  const target = selFromSummary(summary)
  const def = ACTIONS.find((a) => a.id === id)
  if (def?.mutating && !ensureWritable(tab.context)) return
  switch (id) {
    case 'yaml':
    case 'describe':
    case 'edit':
      openDock(tab, id, target)
      return
    case 'graph': {
      const existing = tab.dock.panes.find((p) => p.type === 'graph')
      if (existing && existing.target.uid === target.uid) {
        tabActions.closeDock(tab.id, existing.id)
        return
      }
      tabActions.openDock(tab.id, { type: 'graph', target, opts: {} }, { replaceSameType: true })
      return
    }
    case 'logs':
      if (isPod(target.kind)) openDock(tab, 'logs', target, { container: '' })
      else ui.dialog({ type: 'logs-pod', tabId: tab.id, context: tab.context, target })
      return
    case 'shell':
    case 'shell-choose': {
      const containers = summary.detail.case === 'pod' ? summary.detail.value.containers.filter((c) => !c.init).map((c) => c.name) : []
      const p = protectionOf(tab.context)
      if (id === 'shell' && !p.protected) {
        openDock(tab, 'exec', target, { container: containers[0] ?? '' })
        return
      }
      ui.dialog({ type: 'exec', tabId: tab.id, context: tab.context, target, containers, chooseFirst: id === 'shell-choose' })
      return
    }
    case 'scale': {
      const current = summary.detail.case === 'workload' ? summary.detail.value.desired : 0
      ui.dialog({ type: 'scale', tabId: tab.id, context: tab.context, target, current })
      return
    }
    case 'restart':
      ui.dialog({ type: 'restart', tabId: tab.id, context: tab.context, target })
      return
    case 'delete':
      ui.dialog({ type: 'delete', tabId: tab.id, context: tab.context, target })
      return
    case 'copy-name':
      void copyText(target.name).then((ok) => (ok ? toast.success(`Copied ${target.name}`) : toast.error('Clipboard unavailable')))
      return
    case 'copy-ref': {
      const text = kubectlRef(useCluster.getState().kinds[tab.context] ?? [], refFromSel(tab.context, target))
      void copyText(text).then((ok) => (ok ? toast.success('Copied kubectl reference', { description: text }) : toast.error('Clipboard unavailable')))
      return
    }
  }
}

// ---------- mutations (called from dialogs once confirmed) ----------

function label(t: SelRef) {
  return `${t.kind.kind.toLowerCase()}/${t.name}`
}

export async function doDelete(context: string, target: SelRef, confirmName: string) {
  try {
    await api().resources.delete({ ref: refFromSel(context, target), confirmName })
    toast.success(`Deleted ${label(target)}`, { description: target.namespace ? `in ${target.namespace}` : undefined })
    return true
  } catch (e) {
    toast.error(`Delete ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}

export async function doScale(context: string, target: SelRef, replicas: number, confirmName: string) {
  try {
    await api().resources.scale({ ref: refFromSel(context, target), replicas, confirmName })
    toast.success(`Scaled ${label(target)} to ${replicas}`)
    return true
  } catch (e) {
    toast.error(`Scale ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}

export async function doRestart(context: string, target: SelRef, confirmName: string) {
  try {
    await api().resources.restart({ ref: refFromSel(context, target), confirmName })
    toast.success(`Restarting ${label(target)}`, { description: 'Progress shows in the row status.' })
    return true
  } catch (e) {
    toast.error(`Restart ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}
