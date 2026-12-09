import { Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { FeedStatus } from '@/store/feedReducer'
import { Tip } from '@/components/ui/tooltip'

export function StatusPill({ status, message }: { status: FeedStatus | undefined; message?: string }) {
  if (!status || status === 'synced') return null
  const map: Record<FeedStatus, { text: string; cls: string }> = {
    connecting: { text: 'connecting…', cls: 'text-fg-subtle' },
    syncing: { text: 'syncing…', cls: 'text-progressing' },
    synced: { text: 'synced', cls: '' },
    reconnecting: { text: 'reconnecting…', cls: 'text-warning' },
    forbidden: { text: 'forbidden', cls: 'text-warning' },
    auth: { text: 'auth error', cls: 'text-error' },
    notfound: { text: 'not found', cls: 'text-fg-subtle' },
    error: { text: 'error', cls: 'text-error' },
  }
  const m = map[status]
  return (
    <Tip content={message}>
      <span className={cn('flex items-center gap-1 text-2xs', m.cls)}>
        {(status === 'syncing' || status === 'reconnecting' || status === 'connecting') && <span className="size-1.5 animate-pulse-soft rounded-full bg-current" />}
        {m.text}
      </span>
    </Tip>
  )
}

export function PaneHeader(p: {
  title: string
  subtitle?: string
  focused: boolean
  shown: number
  total: number
  status?: FeedStatus
  message?: string
  overrideNs?: string[]
  filter: string
  filterRef: React.RefObject<HTMLInputElement | null>
  onFilter: (f: string) => void
  onFilterDone: () => void
  hints?: string
  extra?: React.ReactNode
  /** Shown before the title: the Primary Pane's back trail. */
  leading?: React.ReactNode
}) {
  const filtering = p.filter.length > 0
  return (
    <div className={cn('flex h-8 shrink-0 items-center gap-2 border-b border-border px-3', p.focused ? 'bg-pane-focus-header' : 'bg-bg-subtle')}>
      <span className={cn('size-1.5 shrink-0 rounded-full transition-colors', p.focused ? 'bg-accent' : 'bg-transparent')} />
      {p.leading}
      <span className={cn('truncate text-sm font-semibold tracking-[-0.01em]', p.focused ? 'text-accent' : 'text-fg-muted')}>{p.title}</span>
      {p.extra}
      {p.subtitle && <span className="mono truncate text-xs text-fg-subtle">{p.subtitle}</span>}
      <span className="shrink-0 text-xs text-fg-subtle tabular-nums">{filtering && p.shown !== p.total ? `${p.shown.toLocaleString()} / ${p.total.toLocaleString()}` : p.total.toLocaleString()}</span>
      {p.overrideNs && (
        <Tip content="This Pane overrides the Tab's Namespace Scope">
          <span className="shrink-0 rounded border border-accent/30 bg-accent-soft px-1.5 text-2xs font-medium text-accent">ns: {p.overrideNs.length ? p.overrideNs.join(', ') : 'all'}</span>
        </Tip>
      )}
      <StatusPill status={p.status} message={p.message} />
      <div className="flex-1" />
      {p.hints && <span className="hidden shrink-0 text-2xs text-fg-subtle lg:inline">{p.hints}</span>}
      <label
        className={cn(
          'group flex h-6 items-center gap-1 rounded-md border px-1.5 transition-[width,border-color] focus-within:w-56 focus-within:border-accent focus-within:bg-bg focus-within:ring-2 focus-within:ring-accent-soft',
          filtering ? 'w-48 border-accent/40 bg-accent-soft' : 'w-24 border-transparent hover:border-border',
        )}
      >
        <Search className="size-3 shrink-0 text-fg-subtle" />
        <input
          ref={p.filterRef}
          value={p.filter}
          spellCheck={false}
          placeholder="Filter  /"
          className="mono h-full min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:font-sans placeholder:text-fg-subtle"
          onChange={(e) => p.onFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              p.onFilter('')
              p.onFilterDone()
            } else if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'Tab') {
              e.preventDefault()
              p.onFilterDone()
            }
          }}
        />
        {filtering && (
          <button type="button" tabIndex={-1} className="text-fg-subtle hover:text-fg" onClick={() => p.onFilter('')} aria-label="Clear filter">
            <X className="size-3" />
          </button>
        )}
      </label>
    </div>
  )
}
