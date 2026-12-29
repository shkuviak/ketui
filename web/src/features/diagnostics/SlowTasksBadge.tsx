import { Hourglass } from 'lucide-react'
import { Tip } from '@/components/ui/tooltip'
import { useNow } from '@/lib/hooks'
import { cn } from '@/lib/utils'
import { ui, useUi } from '@/store/ui'
import { useTasks } from './store'
import { ongoingRows, paceOf, type TaskRow } from './tasks'

/** Status-bar badge: how many Backend tasks (any Context) run for too long. Hidden when there are none. */
export function SlowTasksBadge() {
  const rows = ongoingRows(useTasks().data.running)
  return rows.length > 0 ? <Badge rows={rows} /> : null
}

// Apart, so that the clock only ticks while something runs.
function Badge({ rows }: { rows: TaskRow[] }) {
  const now = useNow(1000)
  const open = useUi((s) => s.diagnostics)
  const paces = rows.map((r) => paceOf(r.started, now)).filter((p) => p !== 'ok')
  if (!paces.length) return null
  const label = `${paces.length} slow ${paces.length === 1 ? 'task' : 'tasks'}`
  return (
    <Tip content={open ? 'Close the diagnostics' : 'What the Backend is waiting for  (:diag)'} side="top">
      <button
        type="button"
        tabIndex={-1}
        onClick={() => ui.toggleDiagnostics()}
        aria-label={`${label}: ${open ? 'close' : 'open'} the diagnostics`}
        className={cn(
          'flex h-[18px] shrink-0 items-center gap-1.5 rounded px-1.5 font-medium tabular-nums',
          paces.includes('stuck') ? 'bg-error/10 text-error hover:bg-error/20' : 'bg-warning/10 text-warning hover:bg-warning/20',
        )}
      >
        <Hourglass className="size-3" />
        {label}
      </button>
    </Tip>
  )
}
