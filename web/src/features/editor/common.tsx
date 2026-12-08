import { Loader2, TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'
import { kindLabel } from '@/lib/k8s'
import type { SelRef } from '@/store/tabs'

export function ResourceTitle({ target, extra }: { target: SelRef; extra?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span className="text-2xs font-medium uppercase tracking-wide text-fg-subtle">{kindLabel(target.kind, false)}</span>
      <span className="mono truncate text-fg">{target.name}</span>
      {target.namespace && <span className="truncate text-xs text-fg-subtle">· {target.namespace}</span>}
      {extra}
    </div>
  )
}

export function Toolbar({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('flex h-8 shrink-0 items-center gap-2 border-b border-border bg-bg-subtle px-2.5', className)}>{children}</div>
}

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex h-full items-center justify-center gap-2 text-sm text-fg-subtle">
      <Loader2 className="size-3.5 animate-spin" />
      {label}
    </div>
  )
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
      <TriangleAlert className="size-4 text-error" />
      <div className="max-w-lg text-sm text-fg-muted">{message}</div>
      {onRetry && (
        <button className="text-xs text-accent hover:underline" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  )
}
