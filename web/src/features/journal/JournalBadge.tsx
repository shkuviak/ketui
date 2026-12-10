import { Tip } from '@/components/ui/tooltip'
import { activeInvestigation, useInvestigations } from '@/store/investigations'
import { openJournal } from './commands'

/** Status-bar badge while an investigation records (US-19): its title; a click opens the journal. */
export function JournalBadge() {
  const inv = useInvestigations((s) => activeInvestigation(s))
  if (!inv) return null
  return (
    <Tip content="Investigation recording · Alt+J opens the journal" side="top">
      <button
        type="button"
        tabIndex={-1}
        onClick={openJournal}
        aria-label={`Investigation recording: ${inv.title}. Open the journal`}
        className="flex h-[18px] max-w-48 shrink-0 items-center gap-1.5 rounded bg-error/10 px-1.5 font-medium text-error transition-colors hover:bg-error/15"
      >
        <span className="size-1.5 shrink-0 animate-pulse-soft rounded-full bg-error" />
        <span className="truncate">{inv.ticket ?? inv.title}</span>
        <span className="text-error/70 tabular-nums">{inv.entries.length}</span>
      </button>
    </Tip>
  )
}
