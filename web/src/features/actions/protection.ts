import { toast } from 'sonner'
import { useCluster } from '@/store/cluster'
import { ui } from '@/store/ui'
import type { SelRef } from '@/store/tabs'

export interface Protection {
  protected: boolean
  readOnly: boolean
}

export function protectionOf(context: string): Protection {
  const c = useCluster.getState().contexts.find((x) => x.name === context)
  return { protected: !!c?.protected, readOnly: !!c?.readOnly }
}

export function useProtection(context: string): Protection {
  const c = useCluster((s) => s.contexts.find((x) => x.name === context))
  return { protected: !!c?.protected, readOnly: !!c?.readOnly }
}

/** Returns false (and shows the read-only toast, US-12.3) when mutations aren't allowed. */
export function ensureWritable(context: string): boolean {
  if (protectionOf(context).readOnly) {
    toast.warning('Read-only Context', { description: `${context} is read-only. Mutating actions are disabled.` })
    return false
  }
  return true
}

/**
 * Pure confirmation rule (US-7.2, US-12.2): in a Protected Context the typed
 * name must equal the resource name exactly; elsewhere no typing is needed.
 */
export function confirmationSatisfied(p: Protection, resourceName: string, typed: string): boolean {
  if (p.readOnly) return false
  if (!p.protected) return true
  return typed === resourceName
}

/** What to send as `confirm_name`: the typed name in a Protected Context, else empty. */
export function confirmNameFor(p: Protection, typed: string): string {
  return p.protected ? typed : ''
}

/**
 * Asks for the type-the-name confirmation when the Context is Protected.
 * Resolves with the confirm name ('' when not protected) or null if cancelled.
 */
export function askConfirmName(tabId: string, context: string, target: SelRef, verb: string): Promise<string | null> {
  const p = protectionOf(context)
  if (p.readOnly) {
    ensureWritable(context)
    return Promise.resolve(null)
  }
  if (!p.protected) return Promise.resolve('')
  return new Promise((resolve) => {
    ui.dialog({ type: 'confirm-name', tabId, context, target, verb, onConfirm: resolve, onCancel: () => resolve(null) })
  })
}
