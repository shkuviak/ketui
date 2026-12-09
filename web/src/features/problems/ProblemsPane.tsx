import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, KeyRound, Lock, SearchX } from 'lucide-react'
import { Health, type Problem } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope, type BindingSpec } from '@/keys/keys'
import { clamp, cn } from '@/lib/utils'
import { formatAge, tsToMs } from '@/lib/time'
import { setPaneStatus } from '@/store/status'
import { tabActions, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { actionsFor, runAction } from '@/features/actions/actions'
import { useProtection } from '@/features/actions/protection'
import { selFromSummary } from '@/features/actions/navigate'
import { commandsFor, useCommands } from '@/store/commands'
import { toKindId } from '@/lib/k8s'
import { sameSel } from '@/store/tabs'
import { EmptyState, SkeletonRows } from '@/features/panes/ResourcePane'
import { PaneHeader } from '@/features/panes/PaneHeader'
import { DEFAULT_PROBLEM_SORT, PROBLEMS_KEY, openProblems, problemId, problemRows, problemSel } from './problems'
import { newTab } from '@/features/tabs/tabCommands'
import { countBySeverity, useProblems } from './store'
import { KindBadge, PROBLEM_ROW_HEIGHT, ProblemsTable } from './ProblemsTable'
import { BackTrail } from '@/features/panes/BackTrail'

function scopeText(namespaces: string[]): string {
  return namespaces.length ? namespaces.join(', ') : 'all namespaces'
}

/**
 * The Problems view (`!`), shown as a Tab's Primary Pane. Its selection is the problem's resource,
 * so the Linked Panes follow that resource's Layout; Enter jumps to the resource.
 */
export function ProblemsPane(p: { tab: Tab; focused: boolean; active: boolean }) {
  return p.tab.fleet ? <FleetProblems tab={p.tab} focused={p.focused} /> : <ContextProblems {...p} />
}

/**
 * Problems cover one Context (its Problems stream); a fleet Tab offers each member's view in a Tab
 * of its own instead.
 */
function FleetProblems({ tab, focused }: { tab: Tab; focused: boolean }) {
  return (
    <div data-pane={`pane:${tab.id}:primary`} className={cn('pane-frame flex h-full min-h-0 min-w-0 flex-col bg-bg', focused && 'pane-focused')}>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 text-xs font-medium">
        <BackTrail tab={tab} />
        Problems
      </div>
      <EmptyState title="Problems are shown per Context">
        <span>A fleet Tab shows resources of several Contexts; open one Context’s Problems in a Tab of its own.</span>
        <span className="mt-3 flex flex-wrap justify-center gap-2">
          {(tab.fleet ?? []).map((c) => (
            <button key={c} type="button" className="mono rounded border border-border px-2 py-0.5 text-xs hover:bg-bg-muted" onClick={() => openProblems(newTab(c))}>
              {c}
            </button>
          ))}
        </span>
      </EmptyState>
    </div>
  )
}

function ContextProblems({ tab, focused, active }: { tab: Tab; focused: boolean; active: boolean }) {
  const st = useProblems(tab.context, tab.namespaces)
  const protection = useProtection(tab.context)
  const filterRef = useRef<HTMLInputElement>(null)
  const lastIdx = useRef(0)
  const scope = `pane:${tab.id}:primary`
  const filter = tab.primary.filter ?? ''
  const sortKey = `primary:${PROBLEMS_KEY}`
  const sort = tab.sort[sortKey] ?? DEFAULT_PROBLEM_SORT

  const rows = useMemo(() => problemRows(st.problems, filter, sort), [st.problems, filter, sort])
  const counts = useMemo(() => countBySeverity(st.problems), [st.problems])

  // The selected row: its own id (several rows can share a resource), else the Tab's selection.
  const [selId, setSelId] = useState<string | undefined>()
  const tabSel = tab.selection.primary
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [problemId(r), i])), [rows])
  const selIdx = useMemo(() => {
    let i = selId ? (indexOf.get(selId) ?? -1) : -1
    if (i < 0 && tabSel) i = rows.findIndex((r) => r.summary && sameSel(selFromSummary(r.summary), tabSel))
    return i
  }, [rows, indexOf, selId, tabSel])
  if (selIdx >= 0) lastIdx.current = selIdx
  const selected = selIdx >= 0 ? rows[selIdx] : undefined

  const select = (p: Problem | undefined) => {
    setSelId(p ? problemId(p) : undefined)
    tabActions.select(tab.id, 'primary', p ? problemSel(p) : undefined)
  }

  // Keep a valid selection: the vanished row's neighbour, or nothing when the list is empty.
  useEffect(() => {
    if (selected) {
      const sel = problemSel(selected)
      if (sel && !sameSel(sel, tabSel)) tabActions.select(tab.id, 'primary', sel)
      return
    }
    if (!st.synced) return
    if (!rows.length) {
      if (tabSel) tabActions.select(tab.id, 'primary', undefined)
      return
    }
    const p = rows[clamp(lastIdx.current, 0, rows.length - 1)]
    setSelId(problemId(p))
    tabActions.select(tab.id, 'primary', problemSel(p))
  }, [selected, rows, st.synced, tabSel, tab.id])

  useEffect(() => {
    setPaneStatus(tab.id, { status: st.status, message: st.message, shown: rows.length, total: st.problems.length })
  }, [tab.id, st.status, st.message, rows.length, st.problems.length])

  const move = (delta: number) => {
    if (!rows.length) return
    const base = selIdx < 0 ? (delta > 0 ? -1 : rows.length) : selIdx
    select(rows[clamp(base + delta, 0, rows.length - 1)])
  }
  const page = () => {
    const el = document.querySelector(`[data-pane="${scope}"] [role=grid]`)
    return Math.max(1, Math.floor(((el?.clientHeight ?? 400) - PROBLEM_ROW_HEIGHT) / PROBLEM_ROW_HEIGHT) - 1)
  }
  const jump = (p: Problem | undefined) => {
    const sel = p && problemSel(p)
    if (sel) tabActions.drillIn(tab.id, sel)
  }

  useScope(scope, LEVEL.pane, focused && active)
  const kind = selected?.summary?.ref?.kind
  const actionDefs = useMemo(() => actionsFor(kind ? { group: kind.group, kind: kind.kind } : undefined, false), [kind])
  const allCommands = useCommands((s) => s.commands)
  const runnable = commandsFor(allCommands, kind ? toKindId(kind) : undefined, protection.readOnly)
  const bindings: BindingSpec[] = [
    { keys: ['j', 'arrowdown'], description: 'Next problem', group: 'Navigation', handler: () => move(1) },
    { keys: ['k', 'arrowup'], description: 'Previous problem', group: 'Navigation', handler: () => move(-1) },
    { keys: ['pagedown'], description: 'Page down', group: 'Navigation', handler: () => move(page()) },
    { keys: ['pageup'], description: 'Page up', group: 'Navigation', handler: () => move(-page()) },
    { keys: ['home'], description: 'First problem', group: 'Navigation', handler: () => move(-rows.length) },
    { keys: ['end', 'G'], description: 'Last problem', group: 'Navigation', handler: () => move(rows.length) },
    { keys: ['enter'], description: 'Jump to the resource', group: 'Navigation', handler: () => jump(selected) },
    {
      keys: ['/'],
      description: 'Filter problems (name, reason, message…)',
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
    {
      keys: ['O'],
      description: 'Sort by…',
      group: 'Pane',
      handler: () => {
        const cols = [...document.querySelectorAll<HTMLElement>(`[data-pane="${scope}"] [data-sort-id]`)].map((el) => ({ id: el.dataset.sortId ?? '', title: el.textContent || 'Severity' }))
        ui.open({ type: 'sort', columns: cols, current: sort, onPick: (s) => tabActions.setSort(tab.id, sortKey, s) })
      },
    },
    ...actionDefs.map(
      (a): BindingSpec => ({
        keys: a.keys,
        description: a.label,
        group: 'Actions',
        hidden: protection.readOnly && a.mutating,
        handler: () => {
          if (selected?.summary) runAction(a.id, tab, selected.summary)
        },
      }),
    ),
    {
      keys: ['.'],
      description: 'Run a command…',
      group: 'Actions',
      hidden: !runnable.length,
      handler: () => {
        if (!selected?.summary) return false
        ui.open({ type: 'run-menu', tabId: tab.id, targets: [selFromSummary(selected.summary)] })
      },
    },
  ]
  useKeys(scope, bindings)

  const scopeLabel = scopeText(tab.namespaces)
  let body: React.ReactNode
  if (st.status === 'forbidden') {
    body = (
      <EmptyState icon={<Lock className="size-4" />} tone="warning" title={`No permission to read problems in ${scopeLabel}`}>
        {st.message}
      </EmptyState>
    )
  } else if (st.status === 'auth') {
    body = (
      <EmptyState icon={<KeyRound className="size-4" />} tone="error" title={`Credentials for ${tab.context} are expired or invalid`}>
        {st.message || 'Re-run your cluster login, then KETUI reconnects by itself.'}
      </EmptyState>
    )
  } else if (st.status === 'notfound') {
    body = (
      <EmptyState icon={<SearchX className="size-4" />} title="Context not found">
        {st.message}
      </EmptyState>
    )
  } else if (!st.synced) {
    body = <SkeletonRows />
  } else if (!st.problems.length) {
    body = <AllClear scope={scopeLabel} />
  } else if (!rows.length) {
    body = (
      <EmptyState title={`No problems match “${filter}”`}>
        <span>Esc clears the filter.</span>
      </EmptyState>
    )
  } else {
    body = (
      <ProblemsTable
        rows={rows}
        selectedId={selected ? problemId(selected) : undefined}
        focused={focused}
        sort={sort}
        onSort={(s) => tabActions.setSort(tab.id, sortKey, s)}
        onRowClick={(p) => {
          tabActions.focus(tab.id, 'primary')
          select(p)
        }}
        onRowActivate={jump}
        filter={filter}
        showNamespace={tab.namespaces.length !== 1}
        dimmed={st.status === 'reconnecting'}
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
        title="Problems"
        leading={<BackTrail tab={tab} />}
        subtitle={`in ${scopeLabel}`}
        focused={focused}
        shown={rows.length}
        total={st.problems.length}
        status={st.status}
        message={st.message}
        filter={filter}
        filterRef={filterRef}
        onFilter={(f) => tabActions.setFilter(tab.id, 'primary', f)}
        onFilterDone={() => filterRef.current?.blur()}
        hints={selected && focused ? '↵ jump to resource · Esc back' : undefined}
      />
      {st.synced && st.problems.length > 0 && <SeveritySummary errors={counts.errors} warnings={counts.warnings} />}
      <div className="relative min-h-0 flex-1">{body}</div>
      {selected && <ProblemDetail p={selected} />}
    </div>
  )
}

function SeveritySummary({ errors, warnings }: { errors: number; warnings: number }) {
  return (
    <div className="flex h-7 shrink-0 items-center gap-3 border-b border-border px-3 text-xs">
      <span className={cn('flex items-center gap-1.5 tabular-nums', errors ? 'text-error' : 'text-fg-subtle')}>
        <span className="text-[10px] font-bold">✖</span>
        {errors} {errors === 1 ? 'error' : 'errors'}
      </span>
      <span className={cn('flex items-center gap-1.5 tabular-nums', warnings ? 'text-warning' : 'text-fg-subtle')}>
        <span className="text-[9px]">▲</span>
        {warnings} {warnings === 1 ? 'warning' : 'warnings'}
      </span>
      <span className="text-fg-subtle">· most severe first, then most recent</span>
    </div>
  )
}

/** The selected problem in full: the message unwrapped, and when it started. */
function ProblemDetail({ p }: { p: Problem }) {
  const ref = p.summary?.ref
  const err = p.severity === Health.ERROR
  const ms = tsToMs(p.since)
  return (
    <div className="shrink-0 border-t border-border bg-bg-subtle px-3 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <KindBadge kind={ref?.kind?.kind ?? ''} className="shrink-0" />
        <span className="mono min-w-0 truncate text-fg">{ref?.namespace ? `${ref.namespace}/${ref.name}` : ref?.name}</span>
        <span className={cn('shrink-0 font-medium', err ? 'text-error' : 'text-warning')}>{p.reason}</span>
        <span className="flex-1" />
        {p.count > 1 && <span className="shrink-0 text-fg-subtle tabular-nums">×{p.count.toLocaleString()}</span>}
        {ms > 0 && (
          <span className="shrink-0 text-fg-subtle" title={new Date(ms).toLocaleString()}>
            {Date.now() - ms < 10_000 ? 'just now' : `since ${formatAge(ms)} ago`}
          </span>
        )}
      </div>
      {p.message && <div className="mono mt-1 line-clamp-3 text-[11.5px] leading-[1.45] break-words whitespace-pre-wrap text-fg-muted select-text">{p.message}</div>}
    </div>
  )
}

function AllClear({ scope }: { scope: string }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="max-w-md text-center">
        <div className="mx-auto mb-2.5 flex size-9 items-center justify-center rounded-full bg-ok/12 text-ok">
          <CheckCircle2 className="size-[18px]" />
        </div>
        <div className="text-sm font-medium text-fg">No problems in {scope}</div>
        <div className="mt-1 text-xs text-fg-muted">Nothing is crashing, pending or unavailable, and no warnings in the last hour. This view updates live.</div>
      </div>
    </div>
  )
}
