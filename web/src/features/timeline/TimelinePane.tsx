import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { CalendarClock, KeyRound, Lock, SearchX } from 'lucide-react'
import { EVENT } from '@/lib/k8s'
import { LEVEL, useKeys, useScope, type BindingSpec } from '@/keys/keys'
import { clamp, cn } from '@/lib/utils'
import { useAgeClock } from '@/lib/clock'
import { setPaneStatus } from '@/store/status'
import { feedsKey, findSummaryInFeeds, useFeeds } from '@/store/feed'
import { sameSel, tabActions, tabContexts, type Tab } from '@/store/tabs'
import { EmptyState, SkeletonRows } from '@/features/panes/ResourcePane'
import { PaneHeader } from '@/features/panes/PaneHeader'
import { BackTrail } from '@/features/panes/BackTrail'
import { primaryFeedSpecs } from '@/features/panes/primaryFeeds'
import { KindBadge } from '@/features/problems/ProblemsTable'
import { actionBindings } from '@/features/actions/actions'
import { useProtection } from '@/features/actions/protection'
import { DEFAULT_WINDOW, WINDOWS, buildLanes, clockTime, laneSel, position, ticks, windowLabel, type Lane, type TimelineEvent } from './timeline'

export const LANE_HEIGHT = 26

function scopeText(namespaces: string[]): string {
  return namespaces.length ? namespaces.join(', ') : 'all namespaces'
}

/**
 * The Timeline view (`T`, `:timeline`), shown as a Tab's Primary Pane: the events of the Tab's
 * scope on a time axis, one lane per resource. Its selection is the lane's resource, so the
 * Linked Panes follow that resource's Layout; Enter jumps to the resource.
 */
export function TimelinePane({ tab, focused, active }: { tab: Tab; focused: boolean; active: boolean }) {
  const specs = primaryFeedSpecs(tab, EVENT)
  const specsKey = feedsKey(specs)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableSpecs = useMemo(() => specs, [specsKey])
  const view = useFeeds(stableSpecs)
  const now = useAgeClock()
  const [windowMs, setWindowMs] = useState<number>(DEFAULT_WINDOW)
  const [warningsOnly, setWarningsOnly] = useState(false)
  const filterRef = useRef<HTMLInputElement>(null)
  const lastIdx = useRef(0)
  const scope = `pane:${tab.id}:primary`
  const filter = tab.primary.filter ?? ''
  const fleet = tabContexts(tab).length > 1

  const version = view?.version ?? 0
  const lanes = useMemo(
    () => (view ? buildLanes(view.values(), { now, windowMs, filter, warningsOnly }) : []),
    // `view` reads the feeds' live state: `version` says when it changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view, version, now, windowMs, filter, warningsOnly],
  )
  const totals = useMemo(() => {
    let events = 0
    let warnings = 0
    for (const l of lanes) {
      events += l.events.length
      warnings += l.warnings
    }
    return { events, warnings }
  }, [lanes])

  // The selected lane: its own id, else the Tab's selection (restored state, back from a jump).
  const [selId, setSelId] = useState<string | undefined>()
  const tabSel = tab.selection.primary
  const selIdx = useMemo(() => {
    let i = selId ? lanes.findIndex((l) => l.id === selId) : -1
    if (i < 0 && tabSel) i = lanes.findIndex((l) => sameSel(laneSel(l), tabSel))
    return i
  }, [lanes, selId, tabSel])
  if (selIdx >= 0) lastIdx.current = selIdx
  const selected = selIdx >= 0 ? lanes[selIdx] : undefined

  const select = (l: Lane | undefined) => {
    setSelId(l?.id)
    tabActions.select(tab.id, 'primary', l ? laneSel(l) : undefined)
  }

  // Keep a valid selection: the vanished lane's neighbour, or nothing when there are none.
  const synced = !!view?.synced
  useEffect(() => {
    if (selected) {
      const sel = laneSel(selected)
      if (!sameSel(sel, tabSel)) tabActions.select(tab.id, 'primary', sel)
      return
    }
    if (!synced) return
    if (!lanes.length) {
      if (tabSel) tabActions.select(tab.id, 'primary', undefined)
      return
    }
    const l = lanes[clamp(lastIdx.current, 0, lanes.length - 1)]
    setSelId(l.id)
    tabActions.select(tab.id, 'primary', laneSel(l))
  }, [selected, lanes, synced, tabSel, tab.id])

  const status = view?.status ?? 'connecting'
  const message = view?.message ?? ''
  useEffect(() => {
    setPaneStatus(tab.id, { status, message, shown: lanes.length, total: lanes.length })
  }, [tab.id, status, message, lanes.length])

  const move = (delta: number) => {
    if (!lanes.length) return
    const base = selIdx < 0 ? (delta > 0 ? -1 : lanes.length) : selIdx
    select(lanes[clamp(base + delta, 0, lanes.length - 1)])
  }
  const page = () => {
    const el = document.querySelector(`[data-pane="${scope}"] [role=grid]`)
    return Math.max(1, Math.floor(((el?.clientHeight ?? 400) - LANE_HEIGHT) / LANE_HEIGHT) - 1)
  }
  const jump = (l: Lane | undefined) => {
    if (l) tabActions.drillIn(tab.id, laneSel(l))
  }
  const cycleWindow = () => setWindowMs((w) => WINDOWS[(WINDOWS.indexOf(w as (typeof WINDOWS)[number]) + 1) % WINDOWS.length])

  useScope(scope, LEVEL.pane, focused && active)
  // Resource actions on the selected lane, once a watch has its Summary (the Linked Panes usually do).
  const protection = useProtection(selected?.context ?? tab.context)
  const laneSummary = selected ? findSummaryInFeeds(laneSel(selected)) : undefined
  const bindings: BindingSpec[] = [
    { keys: ['j', 'arrowdown'], description: 'Next resource', group: 'Navigation', handler: () => move(1) },
    { keys: ['k', 'arrowup'], description: 'Previous resource', group: 'Navigation', handler: () => move(-1) },
    { keys: ['pagedown'], description: 'Page down', group: 'Navigation', handler: () => move(page()) },
    { keys: ['pageup'], description: 'Page up', group: 'Navigation', handler: () => move(-page()) },
    { keys: ['home'], description: 'Most recent', group: 'Navigation', handler: () => move(-lanes.length) },
    { keys: ['end', 'G'], description: 'Least recent', group: 'Navigation', handler: () => move(lanes.length) },
    { keys: ['enter'], description: 'Jump to the resource', group: 'Navigation', handler: () => jump(selected) },
    { keys: ['w'], description: 'Warnings only (toggle)', group: 'Pane', handler: () => setWarningsOnly((v) => !v) },
    { keys: ['z'], description: 'Time window: 1h → 30m → 15m', group: 'Pane', handler: cycleWindow },
    {
      keys: ['/'],
      description: 'Filter (name, reason, message…)',
      group: 'Pane',
      handler: () => {
        filterRef.current?.focus()
        filterRef.current?.select()
      },
    },
    {
      keys: ['escape'],
      description: 'Clear filter',
      group: 'Pane',
      hidden: true,
      handler: () => {
        if (!filter) return false
        tabActions.setFilter(tab.id, 'primary', '')
      },
    },
    // `w` and `z` are the view's own; no action uses them.
    ...actionBindings(tab, laneSummary, { readOnly: protection.readOnly }),
  ]
  useKeys(scope, bindings)

  const scopeLabel = scopeText(tab.namespaces)
  let body: React.ReactNode
  if (status === 'forbidden') {
    body = (
      <EmptyState icon={<Lock className="size-4" />} tone="warning" title={`No permission to list events in ${scopeLabel}`}>
        {message}
      </EmptyState>
    )
  } else if (status === 'auth') {
    body = (
      <EmptyState icon={<KeyRound className="size-4" />} tone="error" title={`Credentials for ${tab.context} are expired or invalid`}>
        {message || 'Re-run your cluster login, then KETUI reconnects by itself.'}
      </EmptyState>
    )
  } else if (status === 'notfound') {
    body = (
      <EmptyState icon={<SearchX className="size-4" />} title="Context not found">
        {message}
      </EmptyState>
    )
  } else if (!synced) {
    body = <SkeletonRows />
  } else if (!lanes.length) {
    body = filter ? (
      <EmptyState title={`No events match “${filter}”`}>
        <span>Esc clears the filter.</span>
      </EmptyState>
    ) : (
      <EmptyState icon={<CalendarClock className="size-4" />} title={`No ${warningsOnly ? 'warnings' : 'events'} in the last ${windowLabel(windowMs)} in ${scopeLabel}`}>
        <span>The API server keeps events for about an hour. New ones appear here live.</span>
      </EmptyState>
    )
  } else {
    body = (
      <TimelineLanes
        lanes={lanes}
        selectedId={selected?.id}
        focused={focused}
        now={now}
        windowMs={windowMs}
        showContext={fleet}
        showNamespace={tab.namespaces.length !== 1}
        dimmed={status === 'reconnecting'}
        onLaneClick={(l) => {
          tabActions.focus(tab.id, 'primary')
          select(l)
        }}
        onLaneActivate={jump}
      />
    )
  }

  return (
    <div
      data-pane={scope}
      className={cn('pane-frame flex h-full min-h-0 min-w-0 flex-col bg-bg', focused && 'pane-focused')}
      onMouseDown={() => tabActions.focus(tab.id, 'primary')}
    >
      <PaneHeader
        title="Timeline"
        leading={<BackTrail tab={tab} />}
        subtitle={`in ${scopeLabel}`}
        focused={focused}
        shown={lanes.length}
        total={lanes.length}
        status={status}
        message={message}
        filter={filter}
        filterRef={filterRef}
        onFilter={(f) => tabActions.setFilter(tab.id, 'primary', f)}
        onFilterDone={() => filterRef.current?.blur()}
        hints={selected && focused ? '↵ jump to resource · w warnings · z window · Esc back' : undefined}
      />
      <Toolbar
        windowMs={windowMs}
        onWindow={setWindowMs}
        warningsOnly={warningsOnly}
        onWarningsOnly={setWarningsOnly}
        events={totals.events}
        warnings={totals.warnings}
        lanes={lanes.length}
      />
      <div className="relative min-h-0 flex-1">{body}</div>
      {selected && <LaneDetail lane={selected} now={now} />}
    </div>
  )
}

function Toolbar(p: {
  windowMs: number
  onWindow: (ms: number) => void
  warningsOnly: boolean
  onWarningsOnly: (v: boolean) => void
  events: number
  warnings: number
  lanes: number
}) {
  const chip = (on: boolean) => cn('rounded px-1.5 py-px text-2xs font-medium', on ? 'bg-accent-soft text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg')
  return (
    <div className="flex h-7 shrink-0 items-center gap-3 border-b border-border px-3 text-xs">
      <span className="flex items-center gap-0.5" role="group" aria-label="Time window">
        {[...WINDOWS].reverse().map((w) => (
          <button key={w} type="button" tabIndex={-1} className={chip(p.windowMs === w)} aria-pressed={p.windowMs === w} onClick={() => p.onWindow(w)}>
            {windowLabel(w)}
          </button>
        ))}
      </span>
      <button type="button" tabIndex={-1} className={chip(p.warningsOnly)} aria-pressed={p.warningsOnly} onClick={() => p.onWarningsOnly(!p.warningsOnly)}>
        ▲ warnings only
      </button>
      <span className="flex-1" />
      <span className="text-fg-subtle tabular-nums">
        {p.events.toLocaleString()} {p.events === 1 ? 'event' : 'events'} · {p.lanes.toLocaleString()} {p.lanes === 1 ? 'resource' : 'resources'}
        {p.warnings > 0 && (
          <span className="text-warning">
            {' '}
            · {p.warnings.toLocaleString()} {p.warnings === 1 ? 'warning' : 'warnings'}
          </span>
        )}
      </span>
    </div>
  )
}

function useWidth(ref: React.RefObject<HTMLElement | null>) {
  const [w, setW] = useState(1000)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver((e) => setW(e[0].contentRect.width))
    ro.observe(el)
    setW(el.clientWidth || 1000)
    return () => ro.disconnect()
  }, [ref])
  return w
}

function eventTitle(e: TimelineEvent): string {
  const when = e.count > 1 && e.first < e.last ? `${clockTime(e.first, true)} → ${clockTime(e.last, true)}` : clockTime(e.last, true)
  return `${e.type} · ${e.reason}${e.count > 1 ? ` ×${e.count.toLocaleString()}` : ''} · ${when}${e.message ? `\n${e.message}` : ''}`
}

/** An event on the axis: a dot at its last occurrence, plus a bar back to its first for a series. */
function Marker({ e, now, windowMs }: { e: TimelineEvent; now: number; windowMs: number }) {
  const x1 = position(e.first, now, windowMs)
  const x2 = position(e.last, now, windowMs)
  return (
    <>
      {e.count > 1 && x2 - x1 >= 0.5 && (
        <span
          className={cn('pointer-events-none absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full', e.warning ? 'bg-warning/35' : 'bg-fg-subtle/25')}
          style={{ left: `${x1}%`, width: `${x2 - x1}%` }}
        />
      )}
      <span
        title={eventTitle(e)}
        data-event-reason={e.reason}
        className={cn(
          'absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-bg',
          e.warning ? 'bg-warning' : 'bg-fg-subtle',
          e.count > 1 && 'size-2.5',
        )}
        style={{ left: `${x2}%` }}
      />
    </>
  )
}

const LaneRow = memo(function LaneRow(p: {
  lane: Lane
  start: number
  labelWidth: number
  tickPos: number[]
  now: number
  windowMs: number
  selected: boolean
  focused: boolean
  showContext: boolean
  showNamespace: boolean
  onClick: (l: Lane) => void
  onActivate: (l: Lane) => void
}) {
  const { lane: l, selected } = p
  const name = p.showNamespace && l.namespace ? `${l.namespace}/${l.name}` : l.name
  return (
    <div
      role="row"
      aria-selected={selected}
      data-lane-id={l.id}
      className={cn('absolute top-0 left-0 flex w-full cursor-default items-stretch text-sm', selected ? (p.focused ? 'bg-row-selected-focus' : 'bg-row-selected') : 'hover:bg-row-hover')}
      style={{ height: LANE_HEIGHT, transform: `translateY(${p.start}px)` }}
      onMouseDown={(e) => {
        if (e.button === 0) p.onClick(l)
      }}
      onDoubleClick={() => p.onActivate(l)}
    >
      {selected && <span className={cn('absolute top-0 bottom-0 left-0 w-[2px]', p.focused ? 'bg-accent' : 'bg-fg-subtle/50')} />}
      <div role="gridcell" className="flex min-w-0 shrink-0 items-center gap-2 border-r border-border pr-2 pl-3" style={{ width: p.labelWidth }}>
        <KindBadge kind={l.kind.kind} className="shrink-0" />
        {p.showContext && <span className="mono shrink-0 text-2xs text-fg-subtle">{l.context}</span>}
        <span className="mono min-w-0 flex-1 truncate" title={name}>
          {name}
        </span>
        {l.warnings > 0 && <span className="shrink-0 text-2xs text-warning tabular-nums">▲{l.warnings}</span>}
      </div>
      <div role="gridcell" className="relative mx-2 min-w-0 flex-1" aria-label={`${l.events.length} events, last at ${clockTime(l.last)}`}>
        {p.tickPos.map((x) => (
          <span key={x} className="pointer-events-none absolute top-0 bottom-0 w-px bg-border/60" style={{ left: `${x}%` }} />
        ))}
        {l.events.map((e) => (
          <Marker key={e.key} e={e} now={p.now} windowMs={p.windowMs} />
        ))}
      </div>
    </div>
  )
})

interface LanesProps {
  lanes: Lane[]
  selectedId?: string
  focused: boolean
  now: number
  windowMs: number
  showContext: boolean
  showNamespace: boolean
  dimmed?: boolean
  onLaneClick: (l: Lane) => void
  onLaneActivate: (l: Lane) => void
}

/** The lanes under a time axis, virtualised. */
const TimelineLanes = memo(function TimelineLanes(p: LanesProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const width = useWidth(scrollRef)
  const labelWidth = Math.round(clamp(width * 0.3, 180, 380))
  const tickTimes = useMemo(() => ticks(p.now, p.windowMs, width < 700 ? 4 : 7), [p.now, p.windowMs, width])
  const tickPos = useMemo(() => tickTimes.map((t) => position(t, p.now, p.windowMs)), [tickTimes, p.now, p.windowMs])
  // Room for the "now" label, in % of the axis (about 56px).
  const nowRoom = (56 / Math.max(1, width - labelWidth - 16)) * 100

  const virt = useVirtualizer({
    count: p.lanes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => LANE_HEIGHT,
    overscan: 12,
  })
  const selIndex = p.selectedId ? p.lanes.findIndex((l) => l.id === p.selectedId) : -1
  const handlers = useRef({ click: p.onLaneClick, activate: p.onLaneActivate })
  useLayoutEffect(() => {
    handlers.current = { click: p.onLaneClick, activate: p.onLaneActivate }
  })
  const onClick = useCallback((l: Lane) => handlers.current.click(l), [])
  const onActivate = useCallback((l: Lane) => handlers.current.activate(l), [])
  useEffect(() => {
    if (selIndex >= 0) virt.scrollToIndex(selIndex, { align: 'auto' })
  }, [selIndex, virt])

  return (
    <div ref={scrollRef} className={cn('relative h-full overflow-auto', p.dimmed && 'opacity-60 saturate-50 transition-opacity')} role="grid" aria-rowcount={p.lanes.length} aria-label="Timeline">
      <div className="sticky top-0 z-10 flex h-[26px] items-stretch border-b border-border bg-bg-subtle/95 text-2xs font-medium tracking-wide text-fg-subtle uppercase backdrop-blur" role="row">
        <div role="columnheader" className="flex shrink-0 items-center border-r border-border pl-3" style={{ width: labelWidth }}>
          Resource
        </div>
        <div role="columnheader" className="relative mx-2 flex-1 normal-case" aria-label="Time">
          {tickTimes.map((t, i) =>
            // The last few % belong to the "now" label.
            tickPos[i] > 100 - nowRoom ? null : (
              <span key={t} className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 tabular-nums" style={{ left: `${tickPos[i]}%` }}>
                {clockTime(t)}
              </span>
            ),
          )}
          <span className="absolute top-1/2 right-0 -translate-y-1/2 text-accent">now</span>
        </div>
      </div>
      <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
        {virt.getVirtualItems().map((vi) => {
          const l = p.lanes[vi.index]
          if (!l) return null
          return (
            <LaneRow
              key={l.id}
              lane={l}
              start={vi.start}
              labelWidth={labelWidth}
              tickPos={tickPos}
              now={p.now}
              windowMs={p.windowMs}
              selected={l.id === p.selectedId}
              focused={p.focused}
              showContext={p.showContext}
              showNamespace={p.showNamespace}
              onClick={onClick}
              onActivate={onActivate}
            />
          )
        })}
      </div>
    </div>
  )
})

/** The selected lane's events in full, newest first. */
function LaneDetail({ lane, now }: { lane: Lane; now: number }) {
  const events = [...lane.events].reverse()
  return (
    <div className="max-h-[35%] shrink-0 overflow-auto border-t border-border bg-bg-subtle px-3 py-2 text-xs" aria-label="Events of the selected resource">
      <div className="mb-1 flex min-w-0 items-center gap-2">
        <KindBadge kind={lane.kind.kind} className="shrink-0" />
        <span className="mono min-w-0 truncate text-fg">{lane.namespace ? `${lane.namespace}/${lane.name}` : lane.name}</span>
        <span className="flex-1" />
        <span className="shrink-0 text-fg-subtle tabular-nums">
          {lane.events.length} {lane.events.length === 1 ? 'event' : 'events'}
          {lane.occurrences > lane.events.length && ` · ${lane.occurrences.toLocaleString()} occurrences`}
        </span>
      </div>
      <table className="w-full border-collapse">
        <tbody>
          {events.map((e) => (
            <tr key={e.key} className="align-top">
              <td className="py-px pr-3 whitespace-nowrap text-fg-subtle tabular-nums" title={new Date(e.last).toLocaleString()}>
                {clockTime(e.last, true)}
                {now - e.last < 10_000 && <span className="ml-1 text-accent">new</span>}
              </td>
              <td className={cn('py-px pr-3 font-medium whitespace-nowrap', e.warning ? 'text-warning' : 'text-fg-muted')}>
                {e.warning ? '▲ ' : ''}
                {e.reason}
              </td>
              <td className="py-px pr-3 whitespace-nowrap text-fg-subtle tabular-nums">
                {e.count > 1 ? `×${e.count.toLocaleString()} since ${clockTime(e.first)}` : ''}
              </td>
              <td className="mono w-full py-px text-[11.5px] leading-[1.45] break-words whitespace-pre-wrap text-fg-muted select-text">{e.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
