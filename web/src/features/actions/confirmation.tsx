import { useMemo, useState, type ReactNode } from 'react'
import { resourceKey } from '@/lib/k8s'
import { ShieldAlert } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { SelRef } from '@/store/tabs'
import { bulkConfirmationSatisfied, bulkPhrase, confirmationSatisfied, confirmNameFor, protectionOfTargets, useProtectionOfTargets, type TargetsProtection } from './protection'

/**
 * The Protected Context confirmation of a mutation (US-7.2, US-12.2, US-7.6.6), for every dialog
 * that asks for one: one resource → type its name; several → type the phrase (`delete 5`), and
 * each request then carries its own name. The rules are `protection.ts`'s; this module owns how a
 * dialog applies them.
 */

const NOT_PROTECTED: TargetsProtection = { protected: false, readOnly: false, protectedCount: 0, contexts: [] }

/** Whether a change to these targets needs typing: it mutates and one of them is in a Protected Context. */
export function typingRequired(targets: readonly SelRef[], mutating = true): boolean {
  return mutating && protectionOfTargets(targets).protected
}

export interface ConfirmationInput {
  targets: readonly SelRef[]
  /** The bulk phrase's verb: `delete` → `delete 5`. */
  verb: string
  /** False: no typing even in a Protected Context (a custom command that doesn't mutate). */
  mutating?: boolean
  /** `phrase` even for one target (a bulk action on a Selection of one). */
  mode?: 'auto' | 'phrase'
}

export interface ConfirmationState {
  /** The targets' protection as the dialog shows it (none when not mutating). */
  protection: TargetsProtection
  /** Something must be typed. */
  needed: boolean
  /** What must be typed: the resource name or the phrase. */
  expected: string
  kind: 'name' | 'phrase'
  satisfied: boolean
  /**
   * `confirm_name` to send: one resource → [typed name] ('' when not Protected); several → [] and
   * each request carries its own name when its Context is Protected (`bulkConfirmName`).
   */
  confirmNames: string[]
}

/** The confirmation for `typed`, given the targets' protection: pure, for dialogs and tests. */
export function confirmationState(input: ConfirmationInput, ctxProtection: TargetsProtection, typed: string): ConfirmationState {
  const p = input.mutating === false ? NOT_PROTECTED : ctxProtection
  const n = input.targets.length
  const kind = n === 1 && input.mode !== 'phrase' ? 'name' : 'phrase'
  if (kind === 'name') {
    const name = input.targets[0].name
    return { protection: p, needed: p.protected, expected: name, kind, satisfied: confirmationSatisfied(p, name, typed), confirmNames: [confirmNameFor(p, typed)] }
  }
  const phrase = bulkPhrase(input.verb, n, p.protectedCount)
  return { protection: p, needed: p.protected, expected: phrase, kind, satisfied: bulkConfirmationSatisfied(p, input.verb, n, typed, p.protectedCount), confirmNames: [] }
}

export interface Confirmation extends ConfirmationState {
  /** The type-the-name / phrase box (nothing when no typing is needed). */
  field: ReactNode
  /** The footer hint: what to type, else `otherwise`. */
  hint: (otherwise: string) => string
  /** The dialog's main button takes the focus (nothing to type). */
  focusSubmit: boolean
}

/**
 * A dialog's confirmation. `autoFocus` (default true) puts the focus in the box; `disabled` freezes
 * it (a bulk action running).
 */
export function useConfirmation(input: ConfirmationInput & { autoFocus?: boolean; disabled?: boolean }): Confirmation {
  const key = input.targets.map(resourceKey).join('|')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const targets = useMemo(() => input.targets, [key])
  const ctxProtection = useProtectionOfTargets(targets)
  const [typed, setTyped] = useState('')
  const st = confirmationState(input, ctxProtection, typed)
  const ok = st.kind === 'name' ? typed === st.expected : typed.trim().replace(/\s+/g, ' ') === st.expected
  const field = st.needed ? (
    <div className="mx-4 mt-3 rounded-lg border border-protected/30 bg-protected-soft p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs text-fg">
        <ShieldAlert className="size-3.5 shrink-0 text-protected" />
        <span>
          Protected Context. Type <span className="mono rounded bg-bg px-1 font-semibold select-all">{st.expected}</span> to confirm.
          {st.kind === 'phrase' && ' Each request is then sent with its own resource name.'}
        </span>
      </div>
      <Input
        data-autofocus={input.autoFocus === false ? undefined : true}
        value={typed}
        disabled={input.disabled}
        onChange={(e) => setTyped(e.target.value)}
        placeholder={st.expected}
        className={cn('mono', ok && 'border-ok focus:border-ok focus:ring-ok/20')}
        aria-label={st.kind === 'name' ? 'Confirm resource name' : 'Confirm bulk action'}
      />
    </div>
  ) : null
  return {
    ...st,
    field,
    hint: (otherwise) => (st.needed ? (st.kind === 'name' ? 'Type the name, then ↵' : `Type “${st.expected}”, then ↵`) : otherwise),
    focusSubmit: !st.needed,
  }
}
