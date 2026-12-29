import { StatusDot } from '@/features/logs/toolbar'

/** Shown by a view whose stream isn't connected. */
export function Disconnected({ message }: { message: string }) {
  return (
    <span title={message}>
      <StatusDot tone="warning" label="connecting…" pulse />
    </span>
  )
}
