import { toast, type ExternalToast } from 'sonner'
import type { LucideIcon } from 'lucide-react'
import type { ResourceRef } from '@/gen/ketui/v1/types_pb'
import { errorMessage } from '@/api/errors'
import type { SelRef } from '@/store/tabs'
import type { BulkTarget } from '@/store/ui'
import { runBulk, type BulkItemState, type BulkResult } from './bulk'
import { showBulkToast } from './bulkToast'
import { label, plural } from './helpers'
import { refFromSel } from './navigate'
import { askConfirmName, bulkConfirmName } from './protection'

/** What a mutation did to one resource, for its toast. */
export interface Outcome {
  /** Instead of `Deleted pod/api-1`. */
  title?: string
  description?: string
  action?: ExternalToast['action']
  /** Nothing had to change. */
  unchanged?: boolean
}

/**
 * A change to resources, ready to send: its request and its wording, whether it runs on one resource
 * (`mutate`) or on a Selection (`mutateAll`). One with a parameter is made by a function (`scaleTo(3)`).
 */
export interface Mutation {
  /** `Delete`: the button, the confirmation phrase (`delete 5`) and `Delete pod/api-1 failed`. */
  verb: string
  /** `Deleted`. */
  done: string
  /** After the count of a bulk run: `Scaled 5 to 3 replicas`. */
  suffix?: string
  /** How toasts name the resource (default `pod/api-1`). */
  name?: (t: SelRef) => string
  send: (ref: ResourceRef, confirmName: string) => Promise<unknown>
  /** What the toast of one resource says beyond the default, from the response of `send`. */
  outcome?: (res: never, target: SelRef, confirmName: string) => Outcome
}

/** A `Mutation` whose `outcome` reads what its `send` resolves with. */
export function mutation<R>(m: Omit<Mutation, 'send' | 'outcome'> & { send: (ref: ResourceRef, confirmName: string) => Promise<R>; outcome?: (res: R, target: SelRef, confirmName: string) => Outcome }): Mutation {
  return m as Mutation
}

/** How a bulk mutation presents itself in its dialog. */
export interface BulkCopy {
  noun: string
  icon: LucideIcon
  tone?: 'error' | 'warning'
  subtitle: (targets: readonly BulkTarget[]) => string
  /** What a skipped resource isn't: `restartable`. */
  only: string
}

/** Runs a confirmed mutation on one resource; false when it failed. */
export async function mutate(m: Mutation, target: SelRef, confirmName: string): Promise<boolean> {
  const name = (m.name ?? label)(target)
  try {
    const res = await m.send(refFromSel(target), confirmName)
    const { title = `${m.done} ${name}${m.suffix ?? ''}`, unchanged, ...opts } = m.outcome?.(res as never, target, confirmName) ?? {}
    ;(unchanged ? toast : toast.success)(title, opts)
    return true
  } catch (e) {
    toast.error(`${m.verb} ${name} failed`, { description: errorMessage(e) })
    return false
  }
}

/** Runs a mutation that has no dialog: it only asks for the name in a Protected Context. */
export async function askAndMutate(tabId: string, target: SelRef, m: Mutation): Promise<void> {
  const confirmName = await askConfirmName(tabId, target, m.verb.toLowerCase())
  if (confirmName !== null) await mutate(m, target, confirmName)
}

/**
 * Runs a confirmed mutation on several resources, ≤ 4 requests at a time, each in its target's
 * Context. A target in a Protected Context carries its own name as `confirm_name` (the user
 * confirmed the whole batch with the `delete 5` phrase). Partial failures never abort the rest; a
 * summary toast follows.
 */
export async function mutateAll(
  m: Mutation,
  targets: readonly SelRef[],
  opts: { only: string; skipped?: number; onItem?: (index: number, state: BulkItemState, error?: string) => void },
): Promise<BulkResult<SelRef>[]> {
  const results = await runBulk(targets, (sel) => m.send(refFromSel(sel), bulkConfirmName(sel)), { onItem: opts.onItem })
  const extra = opts.skipped ? `${plural(opts.skipped, 'resource')} skipped (not ${opts.only}).` : undefined
  showBulkToast(m.done, results, { extra, suffix: m.suffix })
  return results
}
