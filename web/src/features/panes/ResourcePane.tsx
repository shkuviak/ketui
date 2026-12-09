import { useEffect, useMemo, useRef } from 'react'
import { AlertTriangle, KeyRound, Lock, SearchX, WifiOff } from 'lucide-react'
import type { WatchRequest } from '@/gen/ketui/v1/services_pb'
import type { Column, Kind, Summary } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope, type BindingSpec } from '@/keys/keys'
import { useFeed } from '@/store/feed'
import { useMetrics, metricsKey } from '@/store/metrics'
import { tabActions, type PaneId, type SelRef, type SortSpec, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { cn, clamp } from '@/lib/utils'
import { isPod, NODE, sameKind } from '@/lib/k8s'
import type { FeedStatus } from '@/store/feedReducer'
import { ResourceTable, ROW_HEIGHT } from '@/features/table/ResourceTable'
import { computeRows, defaultSort, isLabelFilter } from '@/features/table/rows'
import { ACTIONS, actionsFor, BULK_ACTION_IDS, bulkActionsFor, runAction, runBulkAction } from '@/features/actions/actions'
import { dispatchSelection, rowId, selectionKey, useMarked } from '@/features/table/selection'
import { SelectionBar } from '@/features/table/SelectionBar'
import { toKindId } from '@/lib/k8s'
import { selFromSummary } from '@/features/actions/navigate'
import { useProtection } from '@/features/actions/protection'
import { commandsForAny, useCommands } from '@/store/commands'
import { PaneHeader } from './PaneHeader'
import { BackTrail } from '@/features/panes/BackTrail'

export interface ResourcePaneProps {
  tab: Tab
  paneId: PaneId
  title: string
  subtitle?: string
  watchKey: string | null
  makeRequest: () => WatchRequest
  kind?: Kind
  /** Kind used for columns when `kind` is unknown (mixed relation results). */
  mixedKinds: boolean
  showNamespace: boolean
  focused: boolean
  active: boolean
  selected?: SelRef
  onSelect: (sel: SelRef | undefined) => void
  onActivate: (s: Summary) => void
  autoSelect: boolean
  /** Namespaces shown in the header badge when the pane overrides the Tab scope. */
  overrideNs?: string[]
  /** Namespaces this pane watches (for the forbidden message). */
  namespaces: string[]
  emptyText: string
  onStatus?: (status: FeedStatus, message: string, shown: number, total: number) => void
  onRows?: (rows: Summary[]) => void
  placeholder?: React.ReactNode
  /** Layout column keys to show (`LayoutPane.columns`). */
  columnKeys?: string[]
  /** Sort from the Layout (undefined = the kind's default); `onSort` writes the Tab's draft. */
  sort?: SortSpec
  onSort?: (s: SortSpec) => void
  /** The Layout's default filter, used until the Pane's filter is changed. */
  defaultFilter?: string
  /** Extra header content (the Layout name on the Primary Pane). */
  headerExtra?: React.ReactNode
}

function matchSel(s: Summary, sel: SelRef | undefined) {
  if (!sel) return false
  if (sel.uid && s.ref?.uid) return s.ref.uid === sel.uid
  return s.ref?.name === sel.name && (s.ref?.namespace ?? '') === sel.namespace && sameKind(s.ref?.kind, sel.kind)
}

const genericColumns: Column[] = []

export function ResourcePane(p: ResourcePaneProps) {
  const { tab, paneId } = p
  const feed = useFeed(p.watchKey, p.makeRequest)
  const state = feed?.state
  const version = state?.version ?? 0
  const scope = `pane:${tab.id}:${paneId}`
  const protection = useProtection(tab.context)
  const filterRef = useRef<HTMLInputElement>(null)
  const lastIdx = useRef(0)

  const filter = (paneId === 'primary' ? tab.primary.filter : tab.filters[paneId]) ?? p.defaultFilter ?? ''
  const columns = p.kind?.columns ?? genericColumns
  const sort: SortSpec = p.sort ?? defaultSort(p.kind?.kind ?? '', columns)

  const isPodKind = !!p.kind && isPod(p.kind)
  const isNodeKind = !!p.kind && sameKind(p.kind, NODE)
  const metrics = useMetrics(tab.context, isNodeKind ? [] : p.namespaces, isNodeKind, (isPodKind || isNodeKind) && p.active)
  const metricsOn = metrics.status === 'available'
  const metricVersion = metricsOn && (sort.id === 'cpu' || sort.id === 'mem') ? metrics.version : 0

  const rows = useMemo(() => {
    if (!state) return []
    const metric = metricsOn
      ? (s: Summary, which: 'cpu' | 'mem') => {
          const ser = metrics.series.get(metricsKey(isNodeKind ? '' : (s.ref?.namespace ?? ''), s.ref?.name ?? ''))
          const arr = which === 'cpu' ? ser?.cpu : ser?.mem
          return arr?.length ? arr[arr.length - 1] : -1
        }
      : undefined
    return computeRows(state.items.values(), filter, sort, columns, metric)
    // version drives recomputation; state is mutated in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, version, filter, sort.id, sort.desc, columns, metricsOn, metricVersion])

  const total = state?.items.size ?? 0
  const status: FeedStatus = state?.status ?? 'connecting'
  const message = state?.message ?? ''

  const selIdx = useMemo(() => rows.findIndex((r) => matchSel(r, p.selected)), [rows, p.selected])
  if (selIdx >= 0) lastIdx.current = selIdx
  const selectedRow = selIdx >= 0 ? rows[selIdx] : undefined

  // Keep the selection valid: fill in uid, fall back to a neighbour when the row vanished.
  const { onSelect, autoSelect, focused } = p
  const synced = !!state?.synced
  useEffect(() => {
    if (selectedRow) {
      if (p.selected && !p.selected.uid && selectedRow.ref?.uid) onSelect(selFromSummary(selectedRow))
      return
    }
    if (!rows.length) {
      if (synced && p.selected && autoSelect && !filter) onSelect(undefined)
      return
    }
    if (!synced && p.selected) return // wait for the snapshot before giving up on a drilled-in selection
    if (autoSelect || focused) onSelect(selFromSummary(rows[clamp(lastIdx.current, 0, rows.length - 1)]))
  }, [selectedRow, rows, synced, autoSelect, focused, p.selected, onSelect, filter])

  const { onStatus, onRows } = p
  useEffect(() => {
    onStatus?.(status, message, rows.length, total)
  }, [onStatus, status, message, rows.length, total])
  useEffect(() => {
    onRows?.(rows)
  }, [onRows, rows])

  const move = (delta: number) => {
    if (!rows.length) return
    const base = selIdx < 0 ? (delta > 0 ? -1 : rows.length) : selIdx
    const n = clamp(base + delta, 0, rows.length - 1)
    onSelect(selFromSummary(rows[n]))
  }
  const page = () => {
    const el = document.querySelector(`[data-pane="${scope}"] [role=grid]`)
    return Math.max(1, Math.floor(((el?.clientHeight ?? 400) - ROW_HEIGHT) / ROW_HEIGHT) - 1)
  }

  useScope(scope, LEVEL.pane, p.focused && p.active)

  const kindForActions = selectedRow?.ref?.kind ?? p.kind
  const actionDefs = useMemo(() => actionsFor(kindForActions ? { group: kindForActions.group, kind: kindForActions.kind } : undefined, false), [kindForActions])

  // ---------- Selection (rows marked for bulk actions, user-specs §7.6) ----------
  const selKey = selectionKey(tab.id, paneId)
  const marked = useMarked(selKey)
  const contentKey = p.placeholder ? null : p.watchKey
  useEffect(() => {
    // Other kind / relation / namespace: start over.
    dispatchSelection(selKey, { type: 'content', content: contentKey })
  }, [selKey, contentKey])
  useEffect(() => {
    // Live updates keep the Selection; rows deleted from the cluster drop out (once the snapshot is complete).
    if (state && synced) dispatchSelection(selKey, { type: 'prune', exists: (id) => state.items.has(id) })
  }, [selKey, state, synced, version])
  const markedItems = useMemo(
    () => (state ? [...marked].map((id) => state.items.get(id)).filter((x): x is Summary => !!x) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [marked, state, version],
  )
  const bulk = markedItems.length > 0
  const bulkDefs = useMemo(
    () => (bulk ? bulkActionsFor(markedItems.map((s) => toKindId(s.ref?.kind ?? { group: '', version: '', kind: '' })), false) : []),
    [bulk, markedItems],
  )
  const hiddenMarked = useMemo(() => {
    if (!bulk) return 0
    let shown = 0
    for (const r of rows) if (marked.has(rowId(r))) shown++
    return markedItems.length - shown
  }, [bulk, rows, marked, markedItems])
  const ids = () => rows.map(rowId)
  const extend = (delta: number) => {
    if (!rows.length) return
    const from = selIdx < 0 ? 0 : selIdx
    const to = clamp(from + delta, 0, rows.length - 1)
    dispatchSelection(selKey, { type: 'extend', rows: ids(), from: rowId(rows[from]), to: rowId(rows[to]) })
    onSelect(selFromSummary(rows[to]))
  }
  // Custom commands (US-7.8): `.` opens the run menu for the Selection, else the cursor row.
  const allCommands = useCommands((s) => s.commands)
  const runTargets = bulk ? markedItems.map(selFromSummary) : selectedRow ? [selFromSummary(selectedRow)] : []
  const runnable = commandsForAny(
    allCommands,
    runTargets.map((t) => t.kind),
    protection.readOnly,
  )
  const bulkKeys = new Set(bulkDefs.flatMap((a) => a.keys))
  const singleDefs = bulk ? actionDefs.filter((a) => !BULK_ACTION_IDS.has(a.id) && !a.keys.some((k) => bulkKeys.has(k))) : actionDefs

  const onSort = (s: SortSpec) => p.onSort?.(s)
  const bindings: Array<BindingSpec | false> = [
    { keys: ['j', 'arrowdown'], description: 'Next row', group: 'Navigation', handler: () => move(1) },
    { keys: ['k', 'arrowup'], description: 'Previous row', group: 'Navigation', handler: () => move(-1) },
    { keys: ['pagedown'], description: 'Page down', group: 'Navigation', handler: () => move(page()) },
    { keys: ['pageup'], description: 'Page up', group: 'Navigation', handler: () => move(-page()) },
    { keys: ['home'], description: 'First row', group: 'Navigation', handler: () => move(-rows.length) },
    { keys: ['end', 'G'], description: 'Last row', group: 'Navigation', handler: () => move(rows.length) },
    {
      keys: ['enter'],
      description: paneId === 'primary' ? 'Focus the Linked Panes' : 'Drill in',
      group: 'Navigation',
      handler: () => {
        if (selectedRow) p.onActivate(selectedRow)
      },
    },
    {
      keys: ['/'],
      description: 'Filter (fuzzy name or label=value)',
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
        tabActions.setFilter(tab.id, paneId, '')
      },
    },
    {
      keys: [' '],
      description: 'Mark / unmark row, then next',
      group: 'Selection',
      handler: () => {
        if (!selectedRow) return
        dispatchSelection(selKey, { type: 'toggle', id: rowId(selectedRow) })
        move(1)
      },
    },
    { keys: ['shift+arrowdown'], description: 'Extend the Selection down', group: 'Selection', handler: () => extend(1) },
    { keys: ['shift+arrowup'], description: 'Extend the Selection up', group: 'Selection', handler: () => extend(-1) },
    {
      keys: ['ctrl+a', 'meta+a'],
      description: 'Select all (filtered) rows',
      group: 'Selection',
      handler: () => dispatchSelection(selKey, { type: 'all', rows: ids() }),
    },
    {
      // Registered after "Clear filter" so it wins: Esc clears the Selection first.
      keys: ['escape'],
      description: 'Clear the Selection',
      group: 'Selection',
      hidden: !bulk,
      handler: () => {
        if (!marked.size) return false
        dispatchSelection(selKey, { type: 'clear' })
      },
    },
    {
      keys: ['O'],
      description: 'Sort by…',
      group: 'Pane',
      handler: () => {
        const cols = [...document.querySelectorAll<HTMLElement>(`[data-pane="${scope}"] [data-sort-id]`)].map((el) => ({ id: el.dataset.sortId ?? '', title: el.textContent ?? '' }))
        ui.open({ type: 'sort', columns: cols, current: sort, onPick: onSort })
      },
    },
    ...singleDefs.map(
      (a): BindingSpec => ({
        keys: a.keys,
        description: bulk ? `${a.label} (cursor row)` : a.label,
        group: 'Actions',
        hidden: protection.readOnly && a.mutating,
        handler: () => {
          if (selectedRow) runAction(a.id, tab, selectedRow)
        },
      }),
    ),
    {
      keys: ['.'],
      description: bulk ? `Run a command (${markedItems.length} selected)…` : 'Run a command…',
      group: bulk ? 'Selection' : 'Actions',
      hidden: !runnable.length,
      handler: () => {
        if (!runTargets.length) return false
        ui.open({ type: 'run-menu', tabId: tab.id, context: tab.context, targets: runTargets })
      },
    },
    ...bulkDefs.map(
      (a): BindingSpec => ({
        keys: a.keys,
        description: `${a.label} (${markedItems.length} selected)`,
        group: 'Selection',
        hidden: protection.readOnly && a.mutating,
        handler: () => runBulkAction(a.id, tab, markedItems),
      }),
    ),
  ]
  useKeys(scope, bindings)

  const kindLabel = p.kind?.kind ? p.kind.resource : 'resources'
  const nsText = p.namespaces.length ? p.namespaces.join(', ') : 'all namespaces'

  let body: React.ReactNode
  if (p.placeholder) {
    body = p.placeholder
  } else if (status === 'forbidden') {
    body = (
      <EmptyState icon={<Lock className="size-4" />} tone="warning" title={`No permission to list ${kindLabel} in ${p.kind?.namespaced === false ? 'the cluster' : nsText}`}>
        {message}
      </EmptyState>
    )
  } else if (status === 'auth') {
    body = (
      <EmptyState icon={<KeyRound className="size-4" />} tone="error" title={`Credentials for ${tab.context} are expired or invalid`}>
        {message || 'Re-run your cluster login (for example your OIDC / cloud CLI login), then KETUI reconnects by itself.'}
      </EmptyState>
    )
  } else if (status === 'notfound') {
    body = (
      <EmptyState icon={<SearchX className="size-4" />} title="Not found">
        {message || 'The resource no longer exists.'}
      </EmptyState>
    )
  } else if (!synced && total === 0) {
    body = <SkeletonRows />
  } else if (rows.length === 0) {
    body = (
      <EmptyState title={filter ? `No ${kindLabel} match “${filter}”` : p.emptyText}>
        {filter ? <span>Esc clears the filter{isLabelFilter(filter) ? ' (label selector)' : ''}.</span> : null}
      </EmptyState>
    )
  } else {
    body = (
      <ResourceTable
        rows={rows}
        columns={columns}
        kind={p.mixedKinds ? undefined : p.kind?.kind}
        mixedKinds={p.mixedKinds}
        showNamespace={p.showNamespace}
        scope={tab.namespaces}
        selectedUid={selectedRow ? selectedRow.ref?.uid || `${selectedRow.ref?.namespace}/${selectedRow.ref?.name}` : undefined}
        focused={p.focused}
        sort={sort}
        onSort={onSort}
        onRowClick={(s, _i, mods) => {
          tabActions.focus(tab.id, paneId)
          if (mods.toggle) dispatchSelection(selKey, { type: 'toggle', id: rowId(s) })
          else if (mods.range && selectedRow) dispatchSelection(selKey, { type: 'extend', rows: ids(), from: rowId(selectedRow), to: rowId(s) })
          onSelect(selFromSummary(s))
        }}
        marked={marked}
        onRowActivate={(s) => p.onActivate(s)}
        changed={state?.changed ?? emptyChanged}
        metrics={isPodKind || isNodeKind ? { view: metrics, nodes: isNodeKind } : undefined}
        filter={filter}
        dimmed={status === 'reconnecting'}
        visible={p.columnKeys}
      />
    )
  }

  return (
    <div
      data-pane={scope}
      className={cn('pane-frame flex h-full min-h-0 min-w-0 flex-col bg-bg', p.focused && 'pane-focused')}
      onMouseDown={() => tabActions.focus(tab.id, paneId)}
    >
      <PaneHeader
        title={p.title}
        subtitle={p.subtitle}
        focused={p.focused}
        shown={rows.length}
        total={total}
        status={p.placeholder ? undefined : status}
        message={message}
        overrideNs={p.overrideNs}
        filter={filter}
        filterRef={filterRef}
        onFilter={(f) => tabActions.setFilter(tab.id, paneId, f)}
        onFilterDone={() => filterRef.current?.blur()}
        leading={paneId === 'primary' ? <BackTrail tab={tab} /> : undefined}
        hints={paneId === 'primary' ? undefined : selectedRow && p.focused ? '↵ drill in' : undefined}
        extra={p.headerExtra}
      />
      {bulk && (
        <SelectionBar
          count={markedItems.length}
          hidden={hiddenMarked}
          actions={bulkDefs}
          readOnly={protection.readOnly}
          onAction={(id) => runBulkAction(id, tab, markedItems)}
          onClear={() => dispatchSelection(selKey, { type: 'clear' })}
        />
      )}
      <div className="relative min-h-0 flex-1">{body}</div>
    </div>
  )
}

const emptyChanged = new Map<string, number>()

export function EmptyState({ icon, title, children, tone }: { icon?: React.ReactNode; title: string; children?: React.ReactNode; tone?: 'warning' | 'error' }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="max-w-md text-center">
        {icon && (
          <div className={cn('mx-auto mb-2 flex size-8 items-center justify-center rounded-full bg-bg-muted text-fg-muted', tone === 'warning' && 'bg-warning/12 text-warning', tone === 'error' && 'bg-error/12 text-error')}>
            {icon}
          </div>
        )}
        <div className="text-sm font-medium text-fg">{title}</div>
        {children && <div className="mt-1 text-xs break-words text-fg-muted">{children}</div>}
      </div>
    </div>
  )
}

export function SkeletonRows({ n = 8 }: { n?: number }) {
  return (
    <div className="space-y-0 pt-[26px]" aria-busy>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="flex h-[26px] items-center gap-3 px-3">
          <span className="size-2 rounded-full bg-bg-muted" />
          <span className="h-2.5 animate-pulse-soft rounded bg-bg-muted" style={{ width: `${30 + ((i * 37) % 40)}%`, animationDelay: `${i * 60}ms` }} />
        </div>
      ))}
    </div>
  )
}

export function StatusIcon({ status }: { status: FeedStatus }) {
  if (status === 'reconnecting') return <WifiOff className="size-3 text-warning" />
  if (status === 'forbidden' || status === 'error') return <AlertTriangle className="size-3 text-warning" />
  return null
}

// Re-exported for the help overlay / status bar hints.
export { ACTIONS }
