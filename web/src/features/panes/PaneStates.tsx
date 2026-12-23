import { cn } from '@/lib/utils'

export function EmptyState({ icon, title, children, tone }: { icon?: React.ReactNode; title: string; children?: React.ReactNode; tone?: 'warning' | 'error' }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="max-w-md text-center">
        {icon && (
          <div className={cn('mx-auto mb-2 flex size-8 items-center justify-center rounded-full bg-bg-muted text-fg-muted', tone === 'warning' && 'bg-warning/12 text-warning', tone === 'error' && 'bg-error/12 text-error')}>
            {icon}
          </div>
        )}
        <div className="text-sm font-medium text-fg">{title}</div>
        {children && <div className="mt-1 text-xs break-words text-fg-muted">{children}</div>}
      </div>
    </div>
  )
}

export function SkeletonRows({ n = 8 }: { n?: number }) {
  return (
    <div className="space-y-0 pt-[26px]" aria-busy>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="flex h-[26px] items-center gap-3 px-3">
          <span className="size-2 rounded-full bg-bg-muted" />
          <span className="h-2.5 animate-pulse-soft rounded bg-bg-muted" style={{ width: `${30 + ((i * 37) % 40)}%`, animationDelay: `${i * 60}ms` }} />
        </div>
      ))}
    </div>
  )
}
