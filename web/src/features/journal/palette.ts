import type { PaletteItem } from '@/features/command-bar/rank'
import { ui } from '@/store/ui'
import { addNote, copyMarkdown, downloadMarkdown, openJournal, pinSelection, startInvestigation, stopInvestigation } from './commands'

/**
 * Command Bar entries of the investigation journal (US-19). `:inv start SUP-1234 title`,
 * `:inv note text`, `:inv stop`, `:inv pin`, `:inv copy`, `:inv download`; typed `:inv …`
 * puts the matching entry first.
 */
export function journalPaletteItems(parsed: { sub: string; arg: string } | null, running: boolean): PaletteItem[] {
  const typed = parsed !== null
  const sub = parsed?.sub ?? ''
  const arg = parsed?.arg.trim() ?? ''
  const boost = (name: string) => (typed && (sub === name || (!sub && name === 'open') || (sub && name.startsWith(sub))) ? 5000 : 0)
  const item = (id: string, title: string, run: () => void, keywords: string[], hint?: string): PaletteItem => ({
    id: `inv:${id}`,
    group: 'Investigation',
    title,
    run,
    keywords: [`investigation ${keywords.join(' ')}`, `inv ${id}`],
    hint,
    boost: boost(id),
  })
  const out: PaletteItem[] = []
  if (sub === 'start' && arg) out.push({ ...item('start', `Start investigation “${arg}”`, () => startInvestigation(arg), ['start new']), boost: 6000 })
  else out.push(item('start', running ? 'Start a new investigation…' : 'Start an investigation…', () => ui.open({ type: 'command', initial: 'inv start ' }), ['start new incident'], ':inv start'))
  if (running) {
    if (sub === 'note' && arg) out.push({ ...item('note', `Add note “${arg}”`, () => addNote(arg), ['note']), boost: 6000 })
    else out.push(item('note', 'Add a note to the investigation…', () => ui.open({ type: 'command', initial: 'inv note ' }), ['note'], ':inv note'))
    out.push(item('pin', 'Pin the selected resource', pinSelection, ['pin evidence'], 'Alt P'))
    out.push(item('stop', 'Stop the investigation', stopInvestigation, ['stop end finish']))
  }
  out.push(item('open', 'Open the investigation journal', openJournal, ['journal open'], 'Alt J'))
  out.push(item('copy', 'Copy the investigation as Markdown', () => void copyMarkdown(), ['copy export markdown']))
  out.push(item('download', 'Download the investigation as Markdown', () => downloadMarkdown(), ['download export markdown']))
  return out
}
