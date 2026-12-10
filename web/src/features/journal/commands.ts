import { toast } from 'sonner'
import { copyText } from '@/lib/utils'
import { findSummaryInFeeds } from '@/store/feed'
import { activeInvestigation, journal, useInvestigations, type Investigation } from '@/store/investigations'
import { useTabs } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { fileName, toMarkdown } from './markdown'
import { pinResource } from './record'

/** User-facing journal commands (US-19), shared by the keys, the Command Bar and the panel. */

export function openJournal() {
  ui.open({ type: 'journal' })
}

export function startInvestigation(title: string) {
  const inv = journal.start(title)
  toast.success(`Investigation started: ${inv.title}`, { description: 'Pages, actions and commands are recorded. Alt+J opens the journal, Alt+P pins the selected resource.' })
}

export function stopInvestigation() {
  const inv = activeInvestigation()
  if (!inv) return
  journal.stop()
  toast.success(`Investigation stopped: ${inv.title}`, { action: { label: 'Copy Markdown', onClick: () => void copyMarkdown(inv.id) } })
}

function notRunning(): boolean {
  if (useInvestigations.getState().active) return false
  toast.message('No investigation running', { description: 'Start one with :inv start <title> (or Alt+J).' })
  return true
}

export function addNote(text: string) {
  if (notRunning()) return
  // In the journal panel the note shows in the list: no toast over the note box.
  if (journal.note(text) && useUi.getState().overlay?.type !== 'journal') toast.success('Note added')
}

/** Alt+P: pins the active Tab's selected resource, with what its row shows. */
export function pinSelection() {
  if (notRunning()) return
  const s = useTabs.getState()
  const tab = s.tabs.find((t) => t.id === s.activeId)
  const sel = tab?.selection.primary
  if (!sel) {
    toast.message('Select a resource to pin')
    return
  }
  if (pinResource(sel, findSummaryInFeeds(sel))) toast.success(`Pinned ${sel.kind.kind.toLowerCase()}/${sel.name}`)
}

function find(id?: string): Investigation | undefined {
  const s = useInvestigations.getState()
  return id ? s.list.find((i) => i.id === id) : (activeInvestigation(s) ?? s.list[0])
}

/** Copies an investigation (default: the running one, else the last) as Markdown. */
export async function copyMarkdown(id?: string) {
  const inv = find(id)
  if (!inv) {
    toast.message('No investigation yet', { description: 'Start one with :inv start <title>.' })
    return
  }
  if (await copyText(toMarkdown(inv))) toast.success('Investigation copied as Markdown', { description: inv.title })
  else toast.error('Copy failed')
}

export function downloadMarkdown(id?: string) {
  const inv = find(id)
  if (!inv) return
  const url = URL.createObjectURL(new Blob([toMarkdown(inv)], { type: 'text/markdown' }))
  const a = document.createElement('a')
  a.href = url
  a.download = fileName(inv)
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
