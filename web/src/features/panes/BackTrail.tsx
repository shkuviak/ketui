import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Fragment } from 'react'
import { cn } from '@/lib/utils'
import { tabActions, type HistoryEntry, type Tab } from '@/store/tabs'
import { Tip } from '@/components/ui/tooltip'
import { pageLabel } from '@/store/visits'
import { changesScope, scopeLabel } from '@/store/pages'

/** Crumbs shown before the older ones collapse into "…". */
const VISIBLE = 2

/** A step's text: the page, and its Namespace Scope when going back to it changes the scope. */
function stepText(entry: HistoryEntry, next: { namespaces: string[] }): string {
  return changesScope(entry, next) ? `${pageLabel(entry)} · ${scopeLabel(entry.namespaces)}` : pageLabel(entry)
}

function Crumb({ entry, next, steps, tabId, primary }: { entry: HistoryEntry; next: { namespaces: string[] }; steps: number; tabId: string; primary?: boolean }) {
  return (
    <button
      type="button"
      className={cn('flex min-w-0 items-center gap-1 rounded px-1 hover:bg-row-hover hover:text-fg', primary ? 'text-fg-muted' : 'text-fg-subtle')}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={() => tabActions.back(tabId, steps)}
    >
      <span className="shrink-0">{stepText(entry, next)}</span>
      {entry.selected && <span className="mono max-w-[16ch] truncate text-fg-subtle">{entry.selected.name}</span>}
    </button>
  )
}

/**
 * Where Esc / Backspace leads (US-5.7): the Primary Pane's navigation history as crumbs before its
 * title, most recent last. Each crumb goes back to that page; older ones collapse into "…".
 */
export function BackTrail({ tab }: { tab: Tab }) {
  const h = tab.history
  if (!h.length) return null
  const shown = h.slice(-VISIBLE)
  const hidden = h.length - shown.length
  // The page each step leads back from: the next step, or the page shown now.
  const nextOf = (i: number) => h[i + 1] ?? tab
  const trail = (
    <div className="flex flex-col gap-0.5 text-xs">
      <span className="opacity-70">Back (Esc / Backspace) to:</span>
      {[...h].reverse().map((e, i) => (
        <span key={i} className={i === 0 ? 'font-medium' : 'opacity-70'}>
          {stepText(e, nextOf(h.length - 1 - i))}
          {e.selected && <span className="mono"> · {e.selected.name}</span>}
        </span>
      ))}
    </div>
  )
  return (
    <Tip content={trail}>
      <nav aria-label="Back trail" className="flex min-w-0 shrink items-center text-xs">
        <button
          type="button"
          aria-label="Back"
          className="rounded p-0.5 text-fg-muted hover:bg-row-hover hover:text-fg"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => tabActions.back(tab.id)}
        >
          <ChevronLeft className="size-3.5" />
        </button>
        {hidden > 0 && (
          <>
            <button type="button" className="rounded px-1 text-fg-subtle hover:bg-row-hover hover:text-fg" onMouseDown={(e) => e.stopPropagation()} onClick={() => tabActions.back(tab.id, h.length)}>
              …
            </button>
            <ChevronRight className="size-3 shrink-0 text-fg-subtle/60" />
          </>
        )}
        {shown.map((e, i) => {
          const steps = shown.length - i
          return (
            <Fragment key={hidden + i}>
              <Crumb entry={e} next={nextOf(hidden + i)} steps={steps} tabId={tab.id} primary={steps === 1} />
              <ChevronRight className="size-3 shrink-0 text-fg-subtle/60" />
            </Fragment>
          )
        })}
      </nav>
    </Tip>
  )
}
