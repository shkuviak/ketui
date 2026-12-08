import { toast } from 'sonner'
import type { CheckExecResponse } from '@/gen/ketui/v1/services_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { refFromSel } from '@/features/actions/navigate'
import { tabActions, type SelRef, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'

/** Calls `ResourceService.CheckExec`; a transport error becomes a not-allowed answer. */
export async function checkExec(context: string, target: SelRef, container = '', signal?: AbortSignal): Promise<Pick<CheckExecResponse, 'allowed' | 'reason' | 'needsConfirmation' | 'containers'>> {
  try {
    return await api().resources.checkExec({ ref: refFromSel(context, target), container }, { signal })
  } catch (e) {
    return { allowed: false, reason: errorMessage(e), needsConfirmation: false, containers: [] }
  }
}

/**
 * Exec pre-flight before any terminal opens: refuses with the Backend's reason (read-only, RBAC,
 * pod not running, …), asks for the type-the-name confirmation in a Protected Context, and only
 * then opens the terminal (which connects the WebSocket).
 */
export async function startShell(tab: Tab, target: SelRef, choose: boolean, fallbackContainers: string[]): Promise<void> {
  const res = await checkExec(tab.context, target)
  if (!res.allowed) {
    toast.error(`Cannot open a shell in ${target.name}`, { description: res.reason || 'exec is not allowed' })
    return
  }
  const containers = res.containers.length ? res.containers : fallbackContainers
  if (!choose && !res.needsConfirmation) {
    tabActions.openDock(tab.id, { type: 'exec', target, opts: { container: containers[0] ?? '' } })
    return
  }
  ui.dialog({ type: 'exec', tabId: tab.id, context: tab.context, target, containers, chooseFirst: choose })
}
