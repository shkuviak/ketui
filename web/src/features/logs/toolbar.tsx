import type { ReactNode } from 'react'
import { Kbd } from '@/components/ui/kbd'
import { Tip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/** Thin toolbar row used by the Logs and Terminal panes. */
export function PaneToolbar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('@container flex h-8 shrink-0 items-center gap-1 overflow-hidden border-b border-border bg-bg-subtle px-2 text-xs whitespace-nowrap', className)}>
      {children}
    </div>
  )
}

export function ToolbarSep() {
  return <div className="mx-1 h-4 w-px bg-border" />
}

/** A pressed-state toggle with its shortcut key shown inline. */
export function ToolbarToggle({
  pressed,
  onClick,
  label,
  hotkey,
  tip,
  icon,
}: {
  pressed: boolean
  onClick: () => void
  label: string
  hotkey?: string
  tip?: string
  icon?: ReactNode
}) {
  return (
    <Tip content={tip ?? label}>
      <button
        type="button"
        aria-pressed={pressed}
        aria-label={label}
        onClick={onClick}
        className={cn(
          'inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors [&_svg]:size-3.5',
          pressed ? 'bg-accent-soft text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg',
        )}
      >
        {icon}
        {/* Narrow panes (a Layout's logs Pane) keep the icons and keys only. */}
        <span className="@max-[60rem]:hidden">{label}</span>
        {hotkey && <Kbd className={cn('h-4 min-w-4 px-0.5 text-[10px]', pressed && 'border-accent/30 text-accent')}>{hotkey}</Kbd>}
      </button>
    </Tip>
  )
}

export function ToolbarButton({ onClick, children, tip, disabled }: { onClick: () => void; children: ReactNode; tip?: string; disabled?: boolean }) {
  return (
    <Tip content={tip}>
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg disabled:opacity-40 [&_svg]:size-3.5"
      >
        {children}
      </button>
    </Tip>
  )
}

/** Small coloured status dot + label. */
export function StatusDot({ tone, label, pulse }: { tone: 'ok' | 'warning' | 'error' | 'muted' | 'progressing'; label: string; pulse?: boolean }) {
  const color = { ok: 'bg-ok', warning: 'bg-warning', error: 'bg-error', muted: 'bg-unknown', progressing: 'bg-progressing' }[tone]
  return (
    <span className="inline-flex items-center gap-1.5 text-fg-muted">
      <span className={cn('size-1.5 rounded-full', color, pulse && 'animate-pulse-soft')} />
      {label}
    </span>
  )
}
