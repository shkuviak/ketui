import { KeyRound, Lock, SearchX } from 'lucide-react'
import type { FeedStatus } from '@/store/feedReducer'
import { EmptyState } from './PaneStates'

/** What a Pane shows instead of its rows when they can't be read; undefined when they can. */
export function unreadable(o: { status: FeedStatus; message: string; /** `list pods in default` */ doing: string; contexts: readonly string[]; missing?: string }): React.ReactNode | undefined {
  switch (o.status) {
    case 'forbidden':
      return (
        <EmptyState icon={<Lock className="size-4" />} tone="warning" title={`No permission to ${o.doing}`}>
          {o.message}
        </EmptyState>
      )
    case 'auth':
      return (
        <EmptyState icon={<KeyRound className="size-4" />} tone="error" title={`Credentials for ${o.contexts.join(', ')} are expired or invalid`}>
          {o.message || 'Re-run your cluster login (for example your OIDC / cloud CLI login), then KETUI reconnects by itself.'}
        </EmptyState>
      )
    case 'notfound':
      return (
        <EmptyState icon={<SearchX className="size-4" />} title={o.missing ?? 'Context not found'}>
          {o.message}
        </EmptyState>
      )
  }
  return undefined
}
