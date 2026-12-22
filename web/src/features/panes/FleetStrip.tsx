import { cn } from '@/lib/utils'
import type { MemberState } from '@/store/feed'
import type { FeedStatus } from '@/store/feedReducer'
import { useCluster } from '@/store/cluster'
import { contextTone } from '@/features/contexts/accent'

const LABEL: Record<FeedStatus, string> = {
  connecting: 'connecting',
  syncing: 'loading',
  synced: '',
  reconnecting: 'reconnecting',
  forbidden: 'no permission',
  auth: 'credentials expired',
  notfound: 'kind not served',
  error: 'error',
}

function dotClass(s: FeedStatus): string {
  switch (s) {
    case 'synced':
      return 'bg-ok'
    case 'connecting':
    case 'syncing':
      return 'animate-pulse bg-unknown'
    case 'reconnecting':
      return 'bg-warning'
    default:
      return 'bg-error'
  }
}

/**
 * A fleet Tab's Contexts under the Primary Pane header (US-3.5): each one's row count and stream
 * state, so a Context that is down, forbidden or lacks the kind shows here without hiding the rows
 * of the others.
 */
export function FleetStrip({ members }: { members: readonly MemberState[] }) {
  const contexts = useCluster((s) => s.contexts)
  return (
    <div data-testid="fleet-strip" className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1 text-xs">
      {members.map((m) => {
        const tone = contextTone(
          contexts.find((c) => c.name === m.context),
          'text-fg-muted',
        )
        const label = LABEL[m.status]
        return (
          <span key={m.context} data-testid={`fleet-member-${m.context}`} data-status={m.status} title={m.message || undefined} className="flex min-w-0 items-center gap-1.5">
            <span className={cn('size-1.5 shrink-0 rounded-full', dotClass(m.status))} />
            <span {...tone} className={cn('mono truncate', tone.className)}>
              {m.context}
            </span>
            {m.synced || m.status === 'synced' ? <span className="tabular-nums text-fg-subtle">{m.count}</span> : null}
            {label && <span className={cn(m.status === 'syncing' || m.status === 'connecting' ? 'text-fg-subtle' : 'text-warning')}>{label}</span>}
          </span>
        )
      })}
    </div>
  )
}
