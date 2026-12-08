import { comboLabel } from '@/keys/dispatcher'
import { cn, isMac } from '@/lib/utils'

export function Kbd({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-border-strong bg-bg-elevated px-1 text-2xs font-medium text-fg-muted shadow-[0_1px_0_var(--border-strong)]',
        className,
      )}
    >
      {children}
    </kbd>
  )
}

/** Renders a combo like "ctrl+k" as a row of key caps. */
export function Combo({ combo, className }: { combo: string; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-0.5', className)}>
      {comboLabel(combo, isMac).map((p, i) => (
        <Kbd key={i}>{p}</Kbd>
      ))}
    </span>
  )
}
