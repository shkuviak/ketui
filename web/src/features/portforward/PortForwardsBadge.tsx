import { Cable } from 'lucide-react'
import { PortForward_State } from '@/gen/ketui/v1/portforward_pb'
import { Tip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { tabActions, type Tab } from '@/store/tabs'
import { isLive, isPortForwards, openPortForwards } from './portforward'
import { usePortForwards } from './store'

/** Status-bar badge: the number of running port-forwards (any Context). Hidden when there are none. */
export function PortForwardsBadge({ tab }: { tab: Tab }) {
  const st = usePortForwards()
  const live = st.list.filter(isLive).length
  const failed = st.list.filter((p) => p.state === PortForward_State.FAILED).length
  const reconnecting = st.list.some((p) => p.state === PortForward_State.RECONNECTING)
  if (live + failed === 0) return null
  const open = isPortForwards(tab.primary.kind)
  return (
    <Tip content={open ? 'Port-forwards open · Esc to go back' : 'Open the port-forwards  (:pf)'} side="top">
      <button
        type="button"
        tabIndex={-1}
        onClick={() => (open ? tabActions.back(tab.id) : openPortForwards(tab.id))}
        aria-label={`${live} port-forwards running${failed ? `, ${failed} failed` : ''}: open the list`}
        className={cn('flex h-[18px] shrink-0 items-center gap-1.5 rounded bg-accent-soft px-1.5 font-medium text-accent tabular-nums transition-colors hover:bg-accent/15', open && 'ring-1 ring-current/25')}
      >
        <Cable className={cn('size-3', reconnecting && 'animate-pulse-soft')} />
        {live}
        {failed > 0 && <span className="text-error">✖ {failed}</span>}
      </button>
    </Tip>
  )
}
