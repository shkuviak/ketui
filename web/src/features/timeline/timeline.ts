import type { Summary } from '@/gen/ketui/v1/types_pb'
import { fuzzyScore } from '@/lib/fuzzy'
import { kindKey, sameKind, toKindId, type KindId } from '@/lib/k8s'
import { tsToMs } from '@/lib/time'
import { tabActions, useTabs, type SelRef } from '@/store/tabs'

/**
 * The Timeline view is shown as the Primary Pane content of a Tab through this pseudo-kind, like
 * the Problems view: it lives in the Tab's history and saved state, so Esc / Backspace go back.
 */
export const TIMELINE: KindId = { group: 'ketui.dev', kind: 'Timeline' }

export function isTimeline(k: { group: string; kind: string } | undefined): boolean {
  return sameKind(k, TIMELINE)
}

export const TIMELINE_KEY = kindKey(TIMELINE)

/** Opens the Timeline view in a Tab (pushing history); `T` again goes back. */
export function toggleTimeline(tabId: string) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab) return
  if (isTimeline(tab.primary.kind)) {
    if (!tabActions.back(tabId)) tabActions.focus(tabId, 'primary')
    return
  }
  tabActions.setPrimaryKind(tabId, TIMELINE, { pushHistory: true })
}

export function openTimeline(tabId: string) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  if (!tab || isTimeline(tab.primary.kind)) return
  tabActions.setPrimaryKind(tabId, TIMELINE, { pushHistory: true })
}

const MIN = 60_000

/**
 * Time windows, widest first. The API server keeps events for one hour by default
 * (`--event-ttl`), so that is the widest window and the default.
 */
export const WINDOWS = [60 * MIN, 30 * MIN, 15 * MIN] as const
export const DEFAULT_WINDOW = WINDOWS[0]

export function windowLabel(ms: number): string {
  return ms >= 60 * MIN ? `${ms / (60 * MIN)}h` : `${ms / MIN}m`
}

/** One event (one Event object: a series of `count` occurrences from `first` to `last`). */
export interface TimelineEvent {
  key: string
  type: string
  warning: boolean
  reason: string
  message: string
  count: number
  first: number
  last: number
}

/** One lane: every event about one resource. */
export interface Lane {
  id: string
  context: string
  kind: KindId
  namespace: string
  name: string
  uid: string
  /** Oldest first. */
  events: TimelineEvent[]
  /** Latest occurrence of any of its events. */
  last: number
  warnings: number
  /** Occurrences (event counts summed). */
  occurrences: number
}

export interface LaneOptions {
  now: number
  windowMs: number
  filter: string
  warningsOnly: boolean
}

function eventOf(s: Summary, now: number): TimelineEvent | undefined {
  if (s.detail.case !== 'event') return undefined
  const d = s.detail.value
  const last = Math.min(tsToMs(d.lastSeen) || tsToMs(s.created), now)
  if (!last) return undefined
  const first = Math.min(tsToMs(d.firstSeen) || last, last)
  return {
    key: `${s.ref?.context}|${s.ref?.uid || s.ref?.name}`,
    type: d.type,
    warning: d.type === 'Warning',
    reason: d.reason,
    message: d.message,
    count: Math.max(d.count, 1),
    first,
    last,
  }
}

function words(q: string): string[] {
  return q.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

/**
 * Groups events into lanes by involved resource: the events whose last occurrence is inside the
 * window, most recently active lane first. The `/` filter matches the resource's name (fuzzy), or
 * every word against its namespace, kind, name and the event's reason and message.
 */
export function buildLanes(events: Iterable<Summary>, o: LaneOptions): Lane[] {
  const from = o.now - o.windowMs
  const q = o.filter.trim().toLowerCase()
  const ws = words(q)
  const lanes = new Map<string, Lane>()
  for (const s of events) {
    const ev = eventOf(s, o.now)
    if (!ev || ev.last < from) continue
    if (o.warningsOnly && !ev.warning) continue
    if (s.detail.case !== 'event') continue
    const inv = s.detail.value.involved
    const context = inv?.context || s.ref?.context || ''
    const kind = toKindId(inv?.kind ?? { group: '', version: '', kind: '' })
    const namespace = inv?.namespace ?? ''
    const name = inv?.name ?? ''
    if (q && fuzzyScore(q, name) < 0) {
      const hay = `${namespace}/${name} ${kind.kind} ${ev.reason} ${ev.message}`.toLowerCase()
      if (!ws.every((w) => hay.includes(w))) continue
    }
    const id = `${context}|${inv?.uid || `${kindKey(kind)}/${namespace}/${name}`}`
    let lane = lanes.get(id)
    if (!lane) {
      lane = { id, context, kind, namespace, name, uid: inv?.uid ?? '', events: [], last: 0, warnings: 0, occurrences: 0 }
      lanes.set(id, lane)
    }
    lane.events.push(ev)
    lane.last = Math.max(lane.last, ev.last)
    lane.occurrences += ev.count
    if (ev.warning) lane.warnings++
  }
  const out = [...lanes.values()]
  for (const l of out) l.events.sort((a, b) => a.last - b.last || a.first - b.first || a.reason.localeCompare(b.reason))
  out.sort((a, b) => b.last - a.last || a.kind.kind.localeCompare(b.kind.kind) || a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
  return out
}

export function laneSel(l: Lane): SelRef {
  return { context: l.context, uid: l.uid, name: l.name, namespace: l.namespace, kind: l.kind }
}

/** Where a time falls on the axis, in % of its width (clamped to the window). */
export function position(t: number, now: number, windowMs: number): number {
  const x = ((t - (now - windowMs)) / windowMs) * 100
  return Math.min(100, Math.max(0, x))
}

const STEPS = [MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN]

/** Axis ticks on round clock times (every 10 minutes for an hour…), oldest first. */
export function ticks(now: number, windowMs: number, maxTicks = 7): number[] {
  const step = STEPS.find((s) => windowMs / s <= maxTicks) ?? STEPS[STEPS.length - 1]
  const out: number[] = []
  for (let t = Math.floor(now / step) * step; t > now - windowMs; t -= step) out.unshift(t)
  return out
}

/** `14:05` (or `14:05:12` with seconds). */
export function clockTime(ms: number, seconds = false): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}${seconds ? `:${p(d.getSeconds())}` : ''}`
}
