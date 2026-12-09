import type { ComponentType, ReactNode } from 'react'
import { Cable, CalendarClock, ShieldAlert } from 'lucide-react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { sameKind, type KindId } from '@/lib/k8s'
import { findSummaryInFeeds } from '@/store/feed'
import type { SelRef, Tab } from '@/store/tabs'
import type { AppCommand } from '@/app/appCommands'
import { ProblemsPane } from '@/features/problems/ProblemsPane'
import { PROBLEMS, openProblems, toggleProblems } from '@/features/problems/problems'
import { findProblemSummary } from '@/features/problems/store'
import { PortForwardsPane } from '@/features/portforward/PortForwardsPane'
import { PORTFORWARDS, openPortForwards } from '@/features/portforward/portforward'
import { TimelinePane } from '@/features/timeline/TimelinePane'
import { TIMELINE, openTimeline, toggleTimeline } from '@/features/timeline/timeline'

export interface PrimaryViewProps {
  tab: Tab
  focused: boolean
  active: boolean
}

/**
 * A Primary view: something other than a kind's table shown as a Tab's Primary Pane (Problems,
 * Timeline, Port-forwards). It is a pseudo-kind (`ketui.dev/<Name>`), so it is saved with the Tab
 * and is a page of its back history like any kind. Every module that treats the Primary Pane asks
 * this registry instead of testing for each view.
 */
export interface PrimaryView {
  kind: KindId
  /** "Problems": page history, back trail, Layout edit mode. */
  label: string
  icon: ComponentType<{ className?: string }>
  /**
   * `selection`: the view's selection is a resource, and the Tab shows that resource kind's Layout
   * with the view as its Primary Pane (Linked Panes follow it). `none`: the view fills the Tab.
   */
  layout: 'selection' | 'none'
  render: (p: PrimaryViewProps) => ReactNode
  /** The selected resource's Summary, for the Panes following it (Containers, Metrics). */
  item?: (sel: SelRef | undefined) => Summary | undefined
  /** Its App Command: opens it from the Command Bar; its key toggles it. */
  command: AppCommand
}

export const PRIMARY_VIEWS: PrimaryView[] = [
  {
    kind: PROBLEMS,
    label: 'Problems',
    icon: ShieldAlert,
    layout: 'selection',
    render: (p) => <ProblemsPane {...p} />,
    item: findProblemSummary,
    command: {
      id: 'problems',
      label: 'Problems: what is broken right now',
      keyLabel: 'Problems view (again: back)',
      keys: ['!'],
      aliases: ['problems', 'problem'],
      keywords: ['problems', 'issues', 'errors', 'broken', 'health'],
      run: openProblems,
      onKey: (id) => id && toggleProblems(id),
    },
  },
  {
    kind: TIMELINE,
    label: 'Timeline',
    icon: CalendarClock,
    layout: 'selection',
    render: (p) => <TimelinePane {...p} />,
    item: findSummaryInFeeds,
    command: {
      id: 'timeline',
      label: 'Timeline: events of the last hour on a time axis',
      keyLabel: 'Timeline view (again: back)',
      keys: ['T'],
      aliases: ['timeline', 'tl'],
      keywords: ['timeline', 'tl', 'events timeline', 'what happened', 'history of events', 'incident'],
      run: openTimeline,
      onKey: (id) => id && toggleTimeline(id),
    },
  },
  {
    kind: PORTFORWARDS,
    label: 'Port-forwards',
    icon: Cable,
    layout: 'none',
    render: (p) => <PortForwardsPane {...p} />,
    command: {
      id: 'portforwards',
      label: 'Port-forwards: list, open, stop',
      hint: ':pf',
      aliases: ['pf', 'portforward', 'portforwards', 'port-forward', 'port-forwards'],
      keywords: ['pf', 'portforwards', 'port-forwards', 'port forward', 'tunnels'],
      run: openPortForwards,
    },
  },
]

/** The Primary view a kind stands for, if it is one. */
export function primaryViewOf(kind: { group: string; kind: string } | undefined): PrimaryView | undefined {
  return kind ? PRIMARY_VIEWS.find((v) => sameKind(v.kind, kind)) : undefined
}

/** Kind whose Layout a Tab shows: its Primary Pane's kind, a Primary view's selected resource kind, or none. */
export function layoutKindOf(tab: Pick<Tab, 'primary' | 'selection'>): KindId | undefined {
  const view = primaryViewOf(tab.primary.kind)
  if (!view) return tab.primary.kind
  return view.layout === 'selection' ? tab.selection.primary?.kind : undefined
}
