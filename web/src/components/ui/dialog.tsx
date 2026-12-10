import * as React from 'react'
import { Dialog as D } from 'radix-ui'
import { cn } from '@/lib/utils'
import { LEVEL, useScope } from '@/keys/keys'

/**
 * Modal dialog. While open it activates a modal key scope, so table
 * shortcuts don't fire underneath. Radix handles focus trap and Esc.
 */
export function Dialog({
  open,
  onOpenChange,
  children,
  className,
  scope,
  top = false,
  label,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  children: React.ReactNode
  className?: string
  scope: string
  /** Position near the top (palette style) instead of centred. */
  top?: boolean
  label: string
}) {
  useScope(scope, LEVEL.overlay, open, true)
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/25 animate-fade-in dark:bg-black/50" />
        <D.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            // Let the first [data-autofocus] element take focus when present.
            const el = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>('[data-autofocus]')
            if (el) {
              e.preventDefault()
              el.focus()
            }
          }}
          className={cn(
            // Centered by layout (inset + auto margins), not translate(-50%): an odd width or
            // height would put the dialog on a half pixel, which WebKitGTK (the Linux desktop
            // app) renders blurry.
            'fixed inset-x-0 z-50 mx-auto w-[min(560px,calc(100vw-32px))] overflow-hidden rounded-xl border border-border bg-bg-elevated shadow-pop animate-pop-in outline-none',
            top ? 'top-[12vh]' : 'inset-y-0 my-auto h-fit',
            className,
          )}
        >
          <D.Title className="sr-only">{label}</D.Title>
          {children}
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

export function DialogHeader({ title, subtitle, icon }: { title: React.ReactNode; subtitle?: React.ReactNode; icon?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 px-4 pt-4 pb-2">
      {icon && <div className="mt-0.5 shrink-0">{icon}</div>}
      <div className="min-w-0">
        <div className="text-[13.5px] font-semibold tracking-[-0.01em]">{title}</div>
        {subtitle && <div className="mt-0.5 text-sm text-fg-muted">{subtitle}</div>}
      </div>
    </div>
  )
}

export function DialogFooter({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="mt-2 flex items-center justify-between gap-2 border-t border-border bg-bg-subtle px-4 py-2.5">
      <div className="text-xs text-fg-subtle">{hint}</div>
      <div className="flex items-center gap-2">{children}</div>
    </div>
  )
}
