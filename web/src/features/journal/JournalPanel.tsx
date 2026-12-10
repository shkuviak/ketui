import { useEffect, useRef, useState } from 'react'
import { Dialog as D } from 'radix-ui'
import { Copy, Download, Eye, FileDiff, NotebookPen, Pin, Play, Square, SquareTerminal, StickyNote, Trash2, X, Zap } from 'lucide-react'
import { Kbd } from '@/components/ui/kbd'
import { LEVEL, useScope } from '@/keys/keys'
import { cn } from '@/lib/utils'
import { journal, useInvestigations, type Entry, type Investigation } from '@/store/investigations'
import { ui, useUi } from '@/store/ui'
import { addNote, copyMarkdown, downloadMarkdown, pinSelection, startInvestigation, stopInvestigation } from './commands'
import { duration } from './markdown'

const ICON: Record<Entry['kind'], typeof Eye> = { start: Play, stop: Square, page: Eye, action: Zap, command: SquareTerminal, edit: FileDiff, note: StickyNote, pin: Pin }

const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5)

function EntryRow({ e, invId }: { e: Entry; invId: string }) {
  const Icon = ICON[e.kind]
  const more = !!(e.detail || e.command)
  const [open, setOpen] = useState(false)
  return (
    <li className="group rounded-md px-2 py-1 hover:bg-row-hover" data-testid="journal-entry">
      <div className="flex min-w-0 items-start gap-2 text-sm">
        <span className="mono w-10 shrink-0 pt-px text-2xs text-fg-subtle tabular-nums">{hhmm(e.at)}</span>
        <Icon className={cn('mt-0.5 size-3.5 shrink-0 text-fg-subtle', e.kind === 'pin' && 'text-accent', e.kind === 'note' && 'text-warning', e.ok === false && 'text-error')} />
        <button
          type="button"
          tabIndex={-1}
          disabled={!more}
          onClick={() => setOpen((o) => !o)}
          className={cn('min-w-0 flex-1 text-left whitespace-pre-wrap break-words', e.ok === false && 'text-error', more && 'cursor-pointer')}
        >
          {e.text}
          {e.ref && e.kind !== 'page' && <span className="ml-1.5 text-2xs text-fg-subtle">{e.ref.context}{e.ref.namespace ? `/${e.ref.namespace}` : ''}</span>}
          {e.kind === 'page' && e.ref && <span className="ml-1.5 text-2xs text-fg-subtle">{e.ref.context}</span>}
          {more && <span className="ml-1.5 text-2xs text-fg-subtle">{open ? '▾' : '▸'}</span>}
        </button>
        <button
          type="button"
          tabIndex={-1}
          aria-label="Remove entry"
          onClick={() => journal.removeEntry(invId, e.id)}
          className="invisible shrink-0 rounded p-0.5 text-fg-subtle group-hover:visible hover:text-error"
        >
          <X className="size-3" />
        </button>
      </div>
      {open && (
        <div className="mt-1 ml-[3.75rem] space-y-1">
          {e.command && <pre className="mono overflow-x-auto rounded bg-bg-muted px-2 py-1 text-2xs text-fg-muted">$ {e.command}</pre>}
          {e.detail && <pre className="mono max-h-60 overflow-auto rounded bg-bg-muted px-2 py-1 text-2xs whitespace-pre text-fg-muted">{e.detail}</pre>}
        </div>
      )}
    </li>
  )
}

function StartBox() {
  const [title, setTitle] = useState('')
  return (
    <form
      className="border-b border-border p-3"
      onSubmit={(e) => {
        e.preventDefault()
        startInvestigation(title)
        setTitle('')
      }}
    >
      <div className="mb-1.5 text-xs text-fg-muted">Start an investigation: pages, actions, commands and edits are recorded until you stop it.</div>
      <div className="flex gap-2">
        <input
          data-autofocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="SUP-1234 payments 502s"
          aria-label="Investigation title"
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-bg px-2 text-sm outline-none focus:border-accent"
        />
        <button type="submit" className="flex h-8 items-center gap-1.5 rounded-md bg-accent px-2.5 text-sm font-medium text-accent-fg hover:bg-accent/90">
          <Play className="size-3.5" /> Start
        </button>
      </div>
    </form>
  )
}

/** Alt+J: the investigation journal side panel (US-19). */
export function JournalPanel() {
  const open = useUi((s) => s.overlay?.type === 'journal')
  const { list, active } = useInvestigations()
  const [viewId, setViewId] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const listRef = useRef<HTMLUListElement>(null)
  useScope('overlay:journal', LEVEL.overlay, open, true)

  // On open: show the running investigation, else the last one.
  useEffect(() => {
    if (!open) return
    setViewId(null)
    setNow(Date.now())
  }, [open])
  const inv: Investigation | undefined = (viewId && list.find((i) => i.id === viewId)) || list.find((i) => i.id === active) || list[0]
  const running = !!inv && inv.id === active
  const count = inv?.entries.length ?? 0
  // New entries: keep the end in view.
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [count, inv?.id, open])

  return (
    <D.Root open={open} onOpenChange={(o) => !o && ui.close()}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/15 animate-fade-in dark:bg-black/35" />
        <D.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            const el = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>('[data-autofocus]')
            if (el) {
              e.preventDefault()
              el.focus()
            }
          }}
          className="fixed top-0 right-0 bottom-0 z-50 flex w-[min(520px,calc(100vw-32px))] flex-col border-l border-border bg-bg-elevated shadow-pop animate-slide-in-right outline-none"
          data-testid="journal-panel"
        >
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3.5">
            <NotebookPen className="size-3.5 shrink-0 text-fg-subtle" />
            <D.Title className="min-w-0 flex-1 truncate text-[13.5px] font-semibold">{inv ? inv.title : 'Investigation journal'}</D.Title>
            {list.length > 1 && (
              <select
                aria-label="Investigation"
                value={inv?.id}
                onChange={(e) => setViewId(e.target.value)}
                className="h-7 max-w-40 rounded border border-border bg-bg px-1 text-xs text-fg-muted outline-none"
              >
                {list.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.id === active ? '● ' : ''}
                    {i.ticket && i.ticket !== i.title ? `${i.ticket} ` : ''}
                    {i.title} · {new Date(i.startedAt).toLocaleDateString()}
                  </option>
                ))}
              </select>
            )}
            <D.Close aria-label="Close" className="rounded p-1 text-fg-subtle hover:bg-row-hover hover:text-fg">
              <X className="size-3.5" />
            </D.Close>
          </div>

          {!active && <StartBox />}

          {inv ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3.5 py-1.5 text-xs text-fg-subtle">
                {running ? (
                  <span className="flex items-center gap-1 font-medium text-error">
                    <span className="size-1.5 animate-pulse-soft rounded-full bg-error" /> recording
                  </span>
                ) : (
                  <span>stopped</span>
                )}
                {inv.ticket && <span className="mono rounded bg-bg-muted px-1 text-fg-muted">{inv.ticket}</span>}
                <span>
                  {new Date(inv.startedAt).toLocaleString()} · {duration((inv.endedAt ?? now) - inv.startedAt)}
                </span>
                <span className="flex-1" />
                <span className="tabular-nums">{count} entries</span>
              </div>
              <ul ref={listRef} className="min-h-0 flex-1 space-y-px overflow-y-auto p-1.5">
                {inv.entries.map((e) => (
                  <EntryRow key={e.id} e={e} invId={inv.id} />
                ))}
              </ul>
            </>
          ) : (
            <div className="flex-1 px-3.5 py-8 text-center text-sm text-fg-muted">No investigation yet.</div>
          )}

          {running && (
            <div className="shrink-0 border-t border-border p-2.5">
              <textarea
                data-autofocus
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    if (note.trim()) {
                      addNote(note)
                      setNote('')
                    }
                  }
                }}
                placeholder="Add a note: a finding, a hypothesis, what you ruled out…"
                aria-label="Note"
                className="w-full resize-none rounded-md border border-border bg-bg px-2 py-1.5 text-sm outline-none focus:border-accent"
              />
            </div>
          )}
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-border bg-bg-subtle px-2.5 py-1.5 text-xs text-fg-muted">
            {running && (
              <>
                <span className="mr-1 flex items-center gap-1 text-fg-subtle">
                  <Kbd>↵</Kbd> note
                </span>
                <PanelButton onClick={pinSelection} icon={<Pin />} label="Pin selected" hint="Alt P" />
              </>
            )}
            <span className="flex-1" />
            {inv && <PanelButton onClick={() => void copyMarkdown(inv.id)} icon={<Copy />} label="Copy Markdown" />}
            {inv && <PanelButton onClick={() => downloadMarkdown(inv.id)} icon={<Download />} label="Download" />}
            {running && <PanelButton onClick={stopInvestigation} icon={<Square />} label="Stop" />}
            {inv && !running && <PanelButton onClick={() => journal.remove(inv.id)} icon={<Trash2 />} label="Delete" danger />}
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

function PanelButton({ onClick, icon, label, hint, danger }: { onClick: () => void; icon: React.ReactNode; label: string; hint?: string; danger?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={hint ? `${label} (${hint})` : label}
      className={cn('flex h-7 items-center gap-1 rounded px-1.5 hover:bg-row-hover hover:text-fg [&_svg]:size-3.5', danger && 'hover:text-error')}
    >
      {icon}
      {label}
    </button>
  )
}
