import { useMemo } from 'react'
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

/**
 * Protection of resources in one or several Contexts (a fleet Tab's Selection): Protected when
 * any of them is, read-only only when all of them are. `protectedCount` counts the resources in
 * a Protected Context.
 */
export interface TargetsProtection extends Protection {
  protectedCount: number
  /** The distinct Contexts, in order of first appearance. */
  contexts: string[]
}

export function protectionOfTargets(targets: readonly SelRef[], lookup: (context: string) => Protection = protectionOf): TargetsProtection {
  const contexts = [...new Set(targets.map((t) => t.context))]
  const byCtx = new Map(contexts.map((c) => [c, lookup(c)]))
  const protectedCount = targets.filter((t) => byCtx.get(t.context)?.protected).length
  return {
    protected: protectedCount > 0,
    readOnly: contexts.length > 0 && contexts.every((c) => byCtx.get(c)?.readOnly),
    protectedCount,
    contexts,
  }
}

/** `protectionOfTargets`, re-rendering when a Context's protection changes. */
export function useProtectionOfTargets(targets: readonly SelRef[]): TargetsProtection {
  const contexts = useCluster((s) => s.contexts)
  return useMemo(() => {
    const lookup = (name: string): Protection => {
      const c = contexts.find((x) => x.name === name)
      return { protected: !!c?.protected, readOnly: !!c?.readOnly }
    }
    return protectionOfTargets(targets, lookup)
  }, [contexts, targets])
}

/**
 * Splits targets into those that can be mutated and those in a read-only Context (skipped, with a
 * toast when every target is read-only).
 */
export function writableTargets<T extends SelRef>(targets: readonly T[]): { writable: T[]; readOnly: T[] } {
  const writable: T[] = []
  const readOnly: T[] = []
  for (const t of targets) (protectionOf(t.context).readOnly ? readOnly : writable).push(t)
  if (!writable.length && readOnly.length) ensureWritable(readOnly[0].context)
  return { writable, readOnly }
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
export function askConfirmName(tabId: string, target: SelRef, verb: string): Promise<string | null> {
  const p = protectionOf(target.context)
  if (p.readOnly) {
    ensureWritable(target.context)
    return Promise.resolve(null)
  }
  if (!p.protected) return Promise.resolve('')
  return new Promise((resolve) => {
    ui.dialog({ type: 'confirm-name', tabId, target, verb, onConfirm: resolve, onCancel: () => resolve(null) })
  })
}

/**
 * Bulk confirmation phrase in a Protected Context: the action and the count, e.g. `delete 5`
 * (instead of one resource name). When only some of the resources are protected (a Selection
 * across Contexts), it names how many: `delete 5 (2 protected)`.
 */
export function bulkPhrase(verb: string, count: number, protectedCount = count): string {
  const base = `${verb.toLowerCase()} ${count}`
  return protectedCount > 0 && protectedCount < count ? `${base} (${protectedCount} protected)` : base
}

/** Bulk counterpart of `confirmationSatisfied`: the typed text must be exactly the phrase (spaces normalised). */
export function bulkConfirmationSatisfied(p: Protection, verb: string, count: number, typed: string, protectedCount = count): boolean {
  if (p.readOnly || count === 0) return false
  if (!p.protected) return true
  return typed.trim().replace(/\s+/g, ' ') === bulkPhrase(verb, count, protectedCount)
}

/** `confirm_name` for one item of a confirmed bulk action: its name when its own Context is Protected. */
export function bulkConfirmName(target: SelRef): string {
  return protectionOf(target.context).protected ? target.name : ''
}
