import { Tip } from '@/components/ui/tooltip'
import { scopeOf } from '@/store/scope'
import { cn } from '@/lib/utils'
import type { Tab } from '@/store/tabs'
import { isProblems, toggleProblems } from './problems'
import { countBySeverity, useProblems } from './store'

/** Status-bar badge: "✖ 2  ▲ 5" for the active Tab's scope. Hidden when there are no problems. */
export function ProblemsBadge({ tab }: { tab: Tab }) {
  // Problems are per Context: none for a fleet Tab.
  // A fleet's Problems view lists each member's: no single-Context badge.
  const scope = scopeOf(tab)
  const st = useProblems(scope.fleet ? null : scope.home, tab.namespaces)
  const { errors, warnings } = countBySeverity(st.problems)
  if (scope.fleet || !st.synced || errors + warnings === 0) return null
  const open = isProblems(tab.primary.kind)
  return (
    <Tip content={open ? 'Problems view open · ! to go back' : 'Open the Problems view  (!)'} side="top">
      <button
        type="button"
        tabIndex={-1}
        onClick={() => toggleProblems(tab.id)}
        aria-label={`${errors} errors, ${warnings} warnings: open the Problems view`}
        className={cn(
          'flex h-[18px] shrink-0 items-center gap-2 rounded px-1.5 font-medium tabular-nums transition-colors',
          errors ? 'bg-error/10 hover:bg-error/18' : 'bg-warning/12 hover:bg-warning/20',
          open && 'ring-1 ring-current/25',
        )}
      >
        {errors > 0 && (
          <span className="flex items-center gap-1 text-error">
            <span className="text-[9.5px] font-bold">✖</span>
            {errors}
          </span>
        )}
        {warnings > 0 && (
          <span className="flex items-center gap-1 text-warning">
            <span className="text-[8.5px]">▲</span>
            {warnings}
          </span>
        )}
      </button>
    </Tip>
  )
}
