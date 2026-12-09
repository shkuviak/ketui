import { useEffect, useMemo, useState } from 'react'
import { Command } from 'cmdk'
import { Dialog as D } from 'radix-ui'
import { Cable, CalendarClock, CornerDownLeft, History, Layers, ShieldAlert, X } from 'lucide-react'
import { Kbd } from '@/components/ui/kbd'
import { LEVEL, useScope } from '@/keys/keys'
import { formatAge } from '@/lib/time'
import { cn } from '@/lib/utils'
import { tabContextLabel, tabContexts, useActiveTab } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { openVisit, pageLabel, searchVisits, useVisits, visitActions, visitKey, visitOf, type Visit } from '@/store/visits'
import { isProblems } from '@/features/problems/problems'
import { isPortForwards } from '@/features/portforward/portforward'
import { isTimeline } from '@/features/timeline/timeline'

function PageIcon({ v }: { v: Visit }) {
  if (isProblems(v.kind)) return <ShieldAlert />
  if (isPortForwards(v.kind)) return <Cable />
  if (isTimeline(v.kind)) return <CalendarClock />
  return <Layers />
}

function Row({ v, current, otherContext, now }: { v: Visit; current: boolean; otherContext: boolean; now: number }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 font-medium">{pageLabel(v)}</span>
        {v.selected && <span className="mono min-w-0 truncate text-[12.5px] text-fg-muted">{v.selected.name}</span>}
        <span className="flex-1" />
        {current ? (
          <span className="shrink-0 rounded bg-accent/15 px-1.5 text-2xs font-medium text-accent">current</span>
        ) : (
          <span className="shrink-0 text-2xs text-fg-subtle tabular-nums">{v.at ? `${formatAge(v.at, now)} ago` : ''}</span>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-fg-subtle">
        {otherContext && <span className="mono shrink-0 rounded bg-bg-muted px-1 text-2xs text-fg-muted" title={v.fleet?.join(', ')}>{tabContextLabel(v)}</span>}
        <span className="mono min-w-0 truncate">{v.namespaces.length ? v.namespaces.join(', ') : 'all namespaces'}</span>
        {v.filter && (
          <span className="mono min-w-0 shrink truncate rounded border border-border px-1 text-2xs text-fg-muted" title="Filter">
            /{v.filter}
          </span>
        )}
      </div>
    </div>
  )
}

/**
 * `H` (Alt H in inputs): page history side panel (US-5.9). Every page shown in a Primary Pane, most
 * recent first, across Tabs and Contexts; reopening one restores its filter and cursor row.
 */
export function HistoryPanel() {
  const open = useUi((s) => s.overlay?.type === 'history')
  const tab = useActiveTab()
  const visits = useVisits((s) => s.visits)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState('')
  const [now, setNow] = useState(() => Date.now())
  useScope('overlay:history', LEVEL.overlay, open, true)

  const currentKey = tab ? visitKey(visitOf(tab)) : ''
  const list = useMemo(() => searchVisits(visits, query), [visits, query])

  // On open: empty query, cursor on the previous page (H then Enter = go back one page).
  useEffect(() => {
    if (!open) return
    setQuery('')
    setNow(Date.now())
    const first = useVisits.getState().visits.find((v) => visitKey(v) !== currentKey)
    setCursor(first ? visitKey(first) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  // Typing: the best match takes the cursor.
  useEffect(() => {
    if (open && query) setCursor(list[0] ? visitKey(list[0]) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  const pick = (v: Visit, newTab = false) => {
    ui.close()
    if (!tab) return
    if (!newTab && visitKey(v) === currentKey) return
    openVisit(tab.id, v, { newTab })
  }
  const remove = (key: string) => {
    const i = list.findIndex((v) => visitKey(v) === key)
    const next = list[i + 1] ?? list[i - 1]
    visitActions.remove(key)
    setCursor(next ? visitKey(next) : '')
  }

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
          className="fixed top-0 right-0 bottom-0 z-50 flex w-[min(440px,calc(100vw-32px))] flex-col border-l border-border bg-bg-elevated shadow-pop animate-slide-in-right outline-none"
        >
          <D.Title className="sr-only">Page history</D.Title>
          <Command
            shouldFilter={false}
            loop
            value={cursor}
            onValueChange={setCursor}
            label="Page history"
            className="flex min-h-0 flex-1 flex-col"
            onKeyDown={(e) => {
              const v = list.find((x) => visitKey(x) === cursor)
              if (!v) return
              if (e.key === 'Enter' && (e.altKey || e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                e.stopPropagation()
                pick(v, true)
              } else if (e.key === 'Delete' && e.shiftKey) {
                e.preventDefault()
                remove(cursor)
              }
            }}
          >
            <div className="flex items-center gap-2 border-b border-border px-3.5">
              <History className="size-3.5 shrink-0 text-fg-subtle" />
              <Command.Input
                data-autofocus
                value={query}
                onValueChange={setQuery}
                placeholder="Search pages: kind, namespace, filter, name, context…"
                className="h-11 min-w-0 flex-1 bg-transparent text-[13.5px] text-fg outline-none placeholder:text-fg-subtle"
              />
              <D.Close aria-label="Close" className="rounded p-1 text-fg-subtle hover:bg-row-hover hover:text-fg">
                <X className="size-3.5" />
              </D.Close>
            </div>
            <Command.List className="min-h-0 flex-1 overflow-y-auto p-1.5">
              <Command.Empty className="px-3 py-8 text-center text-sm text-fg-muted">{visits.length ? 'No page matches' : 'No pages visited yet'}</Command.Empty>
              {list.map((v) => {
                const key = visitKey(v)
                return (
                  <Command.Item
                    key={key}
                    value={key}
                    onSelect={() => pick(v)}
                    className="group flex cursor-default items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-fg data-[selected=true]:bg-bg-muted [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-fg-subtle"
                  >
                    <span className="flex w-4 justify-center self-start pt-0.5">
                      <PageIcon v={v} />
                    </span>
                    <Row v={v} current={key === currentKey} otherContext={!!tab && tabContexts(v).join('+') !== tabContexts(tab).join('+')} now={now} />
                    <CornerDownLeft className={cn('hidden group-data-[selected=true]:block')} />
                  </Command.Item>
                )
              })}
            </Command.List>
          </Command>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-bg-subtle px-3.5 py-2 text-xs text-fg-subtle">
            <span className="flex items-center gap-1">
              <Kbd>↵</Kbd> open
            </span>
            <span className="flex items-center gap-1">
              <Kbd>Alt ↵</Kbd> in a new Tab
            </span>
            <span className="flex items-center gap-1">
              <Kbd>⇧ Del</Kbd> forget
            </span>
            <span className="flex-1" />
            {visits.length > 0 && (
              <button type="button" className="rounded px-1 hover:bg-row-hover hover:text-fg" onClick={() => visitActions.clear()}>
                Clear all
              </button>
            )}
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}
