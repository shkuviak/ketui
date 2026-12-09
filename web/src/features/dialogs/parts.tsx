import { ShieldAlert } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { SelRef } from '@/store/tabs'
import { useProtection, type Protection } from '@/features/actions/protection'

/** Shared pieces of the action dialogs. */

/** The resource an action targets, with its Context (red when Protected). */
export function Target({ t, p }: { t: SelRef; p: Protection }) {
  return (
    <div className="mx-4 mt-1 flex items-center gap-2 rounded-lg border border-border bg-bg-subtle px-3 py-2 text-sm">
      <span className="rounded bg-bg-muted px-1.5 py-px text-2xs font-medium text-fg-muted">{t.kind.kind}</span>
      <span className="mono min-w-0 truncate font-medium">{t.name}</span>
      {t.namespace && <span className="truncate text-xs text-fg-subtle">in {t.namespace}</span>}
      <span className="flex-1" />
      <span className={cn('flex shrink-0 items-center gap-1 text-xs', p.protected ? 'font-medium text-protected' : 'text-fg-subtle')}>
        {p.protected && <ShieldAlert className="size-3.5" />}
        {t.context}
      </span>
    </div>
  )
}

/** A Context's name, red with a shield when it is Protected. */
export function ContextLabel({ context }: { context: string }) {
  const p = useProtection(context)
  return (
    <span className={cn('flex shrink-0 items-center gap-1 text-xs', p.protected ? 'font-medium text-protected' : 'text-fg-subtle')}>
      {p.protected && <ShieldAlert className="size-3.5" />}
      {context}
    </span>
  )
}

/**
 * The Context(s) of a group of targets: its name, or for several Contexts (a fleet Tab's
 * Selection) how many targets each has, e.g. `staging 1 · ⛔ prod-eu 2`.
 */
export function ContextsSummary({ targets }: { targets: readonly SelRef[] }) {
  const counts = new Map<string, number>()
  for (const t of targets) counts.set(t.context, (counts.get(t.context) ?? 0) + 1)
  if (counts.size === 1) return <ContextLabel context={targets[0].context} />
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 normal-case tracking-normal" data-testid="contexts-summary">
      {[...counts].map(([c, n]) => (
        <span key={c} className="flex items-center gap-1">
          <ContextLabel context={c} />
          <span className="text-xs text-fg-muted tabular-nums">{n}</span>
        </span>
      ))}
    </span>
  )
}

/** A compact list of targets (multi-target dialogs), with each one's Context when they differ. */
export function TargetList({ targets }: { targets: readonly SelRef[] }) {
  const multi = new Set(targets.map((t) => t.context)).size > 1
  return (
    <div className="mx-4 mt-1 rounded-lg border border-border bg-bg-subtle text-sm">
      {multi && (
        <div className="border-b border-border px-3 py-1.5">
          <ContextsSummary targets={targets} />
        </div>
      )}
      <ul className="max-h-40 overflow-y-auto px-3 py-1.5">
        {targets.map((t) => (
          <li key={`${t.context}/${t.namespace}/${t.name}`} className="flex items-center gap-2 py-0.5">
            {multi && <ContextLabel context={t.context} />}
            <span className="mono truncate">{t.name}</span>
            {t.namespace && <span className="truncate text-xs text-fg-subtle">{t.namespace}</span>}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Type-the-name input shown in Protected Contexts (US-12.2). */
export function NameConfirm({ p, name, value, onChange, autoFocus }: { p: Protection; name: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  if (!p.protected) return null
  const ok = value === name
  return (
    <div className="mx-4 mt-3 rounded-lg border border-protected/30 bg-protected-soft p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs text-fg">
        <ShieldAlert className="size-3.5 text-protected" />
        Protected Context. Type <span className="mono rounded bg-bg px-1 font-semibold select-all">{name}</span> to confirm.
      </div>
      <Input
        data-autofocus={autoFocus ? true : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={name}
        className={cn('mono', ok && 'border-ok focus:border-ok focus:ring-ok/20')}
        aria-label="Confirm resource name"
      />
    </div>
  )
}

export function IconBubble({ children, tone }: { children: React.ReactNode; tone?: 'error' | 'warning' }) {
  return (
    <span
      className={cn(
        'flex size-7 items-center justify-center rounded-lg bg-accent-soft text-accent [&_svg]:size-3.5',
        tone === 'error' && 'bg-error/10 text-error',
        tone === 'warning' && 'bg-warning/12 text-warning',
      )}
    >
      {children}
    </span>
  )
}
