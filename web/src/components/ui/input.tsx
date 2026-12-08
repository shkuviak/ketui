import * as React from 'react'
import { cn } from '@/lib/utils'

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      spellCheck={false}
      autoComplete="off"
      className={cn(
        'h-7 w-full rounded-md border border-border-strong bg-bg px-2 text-sm text-fg placeholder:text-fg-subtle outline-none transition-shadow focus:border-accent focus:ring-2 focus:ring-accent-soft',
        className,
      )}
      {...props}
    />
  )
}
