import { useUi } from '@/store/ui'
import { LogsView } from './LogsView'
import { TasksView } from './TasksView'

/**
 * What the Backend is doing (user-specs §20): its ongoing tasks and its logs. It belongs to the app,
 * not to a Tab: it stays next to the Pane that is slow, and through a change of Tab or Context.
 */
export function DiagnosticsPanel() {
  const open = useUi((s) => s.diagnostics)
  if (!open) return null
  return (
    <section aria-label="Diagnostics" data-testid="diagnostics" className="grid h-[38vh] min-h-48 shrink-0 grid-cols-2 border-t border-border-strong bg-bg">
      <TasksView />
      <LogsView />
    </section>
  )
}
