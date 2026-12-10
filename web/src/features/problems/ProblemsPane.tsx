import { useEffect, useMemo, useRef } from 'react'
import { scopeOf } from '@/store/scope'
import { CheckCircle2, KeyRound, Lock, SearchX } from 'lucide-react'
import { Health, type Problem } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope, type BindingSpec } from '@/keys/keys'
import { cn } from '@/lib/utils'
import { formatAge, tsToMs } from '@/lib/time'
import { setPaneStatus } from '@/store/status'
import { tabActions, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { actionBindings } from '@/features/actions/actions'
import { useActionTargets } from '@/features/actions/targets'
import { useProtection } from '@/features/actions/protection'
import { selFromSummary } from '@/features/actions/navigate'
import { commandsFor, useCommands } from '@/store/commands'
import { toKindId } from '@/lib/k8s'
import { EmptyState, SkeletonRows } from '@/features/panes/ResourcePane'
import { PaneHeader } from '@/features/panes/PaneHeader'
import { DEFAULT_PROBLEM_SORT, PROBLEMS_KEY, openProblems, problemId, problemRows, problemSel } from './problems'
import { newTab } from '@/features/tabs/tabCommands'
import { countBySeverity, useProblems } from './store'
import { KindBadge, PROBLEM_ROW_HEIGHT, ProblemsTable } from './ProblemsTable'
import { BackTrail } from '@/features/panes/BackTrail'
import { useSelectionList } from '@/features/panes/useSelectionList'

function scopeText(namespaces: string[]): string {
  return namespaces.length ? namespaces.join(', ') : 'all namespaces'
}

/**
 * The Problems view (`!`), shown as a Tab's Primary Pane. Its selection is the problem's resource,
 * so the Linked Panes follow that resource's Layout; Enter jumps to the resource.
 */
export function ProblemsPane(p: { tab: Tab; focused: boolean; active: boolean }) {
  return scopeOf(p.tab).fleet ? <FleetProblems tab={p.tab} focused={p.focused} /> : <ContextProblems {...p} />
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
          {scopeOf(tab).contexts.map((c) => (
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
  const scope = `pane:${tab.id}:primary`
  const filter = tab.primary.filter ?? ''
  const sortKey = `primary:${PROBLEMS_KEY}`
  const sort = tab.sort[sortKey] ?? DEFAULT_PROBLEM_SORT

  const rows = useMemo(() => problemRows(st.problems, filter, sort), [st.problems, filter, sort])
  const counts = useMemo(() => countBySeverity(st.problems), [st.problems])

  const list = useSelectionList({
    tab,
    rows,
    idOf: problemId,
    selOf: problemSel,
    synced: st.synced,
    scope,
    rowHeight: PROBLEM_ROW_HEIGHT,
    filterRef,
    filter,
    labels: { next: 'Next problem', prev: 'Previous problem', first: 'First problem', last: 'Last problem', filter: 'Filter problems (name, reason, message…)' },
  })
  const { selected, select, jump } = list

  useEffect(() => {
    setPaneStatus(tab.id, { status: st.status, message: st.message, shown: rows.length, total: st.problems.length })
  }, [tab.id, st.status, st.message, rows.length, st.problems.length])

  useScope(scope, LEVEL.pane, focused && active)
  const kind = selected?.summary?.ref?.kind
  const allCommands = useCommands((s) => s.commands)
  const runnable = commandsFor(allCommands, kind ? toKindId(kind) : undefined, protection.readOnly)
  // A Problem's row comes from its own Context: its protection decides the actions.
  const acts = useActionTargets(selected?.summary)
  const bindings: BindingSpec[] = [
    ...list.bindings,
    {
      keys: ['O'],
      description: 'Sort by…',
      group: 'Pane',
      handler: () => {
        const cols = [...document.querySelectorAll<HTMLElement>(`[data-pane="${scope}"] [data-sort-id]`)].map((el) => ({ id: el.dataset.sortId ?? '', title: el.textContent || 'Severity' }))
        ui.open({ type: 'sort', columns: cols, current: sort, onPick: (s) => tabActions.setSort(tab.id, sortKey, s) })
      },
    },
    ...actionBindings(tab, acts),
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
