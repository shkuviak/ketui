import * as React from 'react'
import { Tooltip as T } from 'radix-ui'
import { cn } from '@/lib/utils'

export const TooltipProvider = T.Provider

export function Tip({ content, children, side = 'bottom', className }: { content: React.ReactNode; children: React.ReactNode; side?: 'top' | 'bottom' | 'left' | 'right'; className?: string }) {
  if (!content) return <>{children}</>
  return (
    <T.Root>
      <T.Trigger asChild>{children}</T.Trigger>
      <T.Portal>
        <T.Content
          side={side}
          sideOffset={6}
          className={cn('z-[60] max-w-xs rounded-md bg-fg px-2 py-1 text-xs text-bg shadow-pop animate-fade-in', className)}
        >
          {content}
        </T.Content>
      </T.Portal>
    </T.Root>
  )
}
