import { ShieldAlert } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { SelRef } from '@/store/tabs'
import type { Protection } from '@/features/actions/protection'

/** Shared pieces of the action dialogs. */

export function Target({ t, context, p }: { t: SelRef; context: string; p: Protection }) {
  return (
    <div className="mx-4 mt-1 flex items-center gap-2 rounded-lg border border-border bg-bg-subtle px-3 py-2 text-sm">
      <span className="rounded bg-bg-muted px-1.5 py-px text-2xs font-medium text-fg-muted">{t.kind.kind}</span>
      <span className="mono min-w-0 truncate font-medium">{t.name}</span>
      {t.namespace && <span className="truncate text-xs text-fg-subtle">in {t.namespace}</span>}
      <span className="flex-1" />
      <span className={cn('flex shrink-0 items-center gap-1 text-xs', p.protected ? 'font-medium text-protected' : 'text-fg-subtle')}>
        {p.protected && <ShieldAlert className="size-3.5" />}
        {context}
      </span>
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
