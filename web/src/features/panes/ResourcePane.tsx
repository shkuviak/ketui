import { useCallback, useEffect, useMemo, useRef } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { Column, Kind, Summary } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope, type BindingSpec } from '@/keys/keys'
import { feedsKey, useFeeds, type FeedSpec } from '@/store/feed'
import { useMetrics, type MetricsView } from '@/store/metrics'
import { tabActions, type PaneId, type SelRef, type SortSpec, type Tab } from '@/store/tabs'
import { kindSettled, loadKind, useCluster } from '@/store/cluster'
import { ui } from '@/store/ui'
import { cn, clamp } from '@/lib/utils'
import { isPod, NODE, resourceKey, sameKind, kindKey, type KindId } from '@/lib/k8s'
import type { FeedStatus } from '@/store/feedReducer'
import { ResourceTable, ROW_HEIGHT } from '@/features/table/ResourceTable'
import { computeRows, defaultSort, isLabelFilter } from '@/features/table/rows'
import { parseFilter, usesMetrics } from '@/features/table/filter'
import { actionBindings, runBulkAction } from '@/features/actions/actions'
import { dispatchSelection, rowId, selectionKey, useMarked } from '@/features/table/selection'
import { SelectionBar } from '@/features/table/SelectionBar'
import { useActionTargets } from '@/features/actions/targets'
import { FleetStrip } from './FleetStrip'
import { useLiveRows } from '@/features/table/useLiveRows'
import { commandsForAny, useCommands } from '@/store/commands'
import { scopeText } from '@/store/scope'
import { PaneHeader } from './PaneHeader'
import { EmptyState, SkeletonRows } from './PaneStates'
import { unreadable } from './unreadable'
import { listKeys, markKeys } from './listKeys'
import { useRowCursor } from './useRowCursor'
import { BackTrail } from '@/features/panes/BackTrail'
import { viewColumns, withExtraColumns, type MetricOf } from '@/features/table/columns'
import { copyViewMarkdown, useViewExport, viewKey } from '@/features/export/viewExport'

export interface ResourcePaneProps {
  tab: Tab
  paneId: PaneId
  title: string
  subtitle?: string
  /** The watches the Pane shows: none (placeholder), one, or one per Context (fleet Tab). */
  feeds: FeedSpec[]
  kind?: Kind
  /** The kind asked for: `kind` is undefined until the Backend has described it. */
  kindId?: KindId
  /** Kind used for columns when `kind` is unknown (mixed relation results). */
  mixedKinds: boolean
  /** Columns shown after the kind's: what a Relation says about its members. */
  extraColumns?: Column[]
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

/** The latest value of each metric. */
const latest =
  (metrics: MetricsView): MetricOf =>
  (s, which) =>
    metrics.series(s.ref?.context ?? '', s.ref?.namespace ?? '', s.ref?.name ?? '')?.[which].at(-1)

const genericColumns: Column[] = []
const noRows: Summary[] = []

export function ResourcePane(p: ResourcePaneProps) {
  const { tab, paneId } = p
  const view = useFeeds(p.feeds)
  const version = view?.version ?? 0
  const scope = `pane:${tab.id}:${paneId}`
  const filterRef = useRef<HTMLInputElement>(null)

  const filter = (paneId === 'primary' ? tab.primary.filter : tab.filters[paneId]) ?? p.defaultFilter ?? ''
  const kindColumns = p.kind?.columns ?? genericColumns
  const columns = useMemo(() => withExtraColumns(kindColumns, p.extraColumns), [kindColumns, p.extraColumns])
  const sort: SortSpec = p.sort ?? defaultSort(p.kind?.kind ?? '', columns)

  const isPodKind = !!p.kind && isPod(p.kind)
  const isNodeKind = !!p.kind && sameKind(p.kind, NODE)
  const contexts = useMemo(() => p.feeds.map((f) => f.context), [p.feeds])
  // Rows from several Contexts: a Context column and each one's state.
  const fleet = contexts.length > 1
  const metrics = useMetrics(contexts, isNodeKind ? [] : p.namespaces, isNodeKind, (isPodKind || isNodeKind) && p.active)
  const metricsOn = metrics.status === 'available'
  const parsedFilter = useMemo(() => parseFilter(filter, columns), [filter, columns])
  const metricVersion = metricsOn && (sort.id === 'cpu' || sort.id === 'mem' || usesMetrics(parsedFilter)) ? metrics.version : 0

  // Rows wait until their kind is known in their Contexts: their columns and actions follow it.
  // Rows of mixed kinds may be of any kind.
  const rowKind = p.mixedKinds ? undefined : (p.kind ?? p.kindId)
  const rowKindKey = kindKey(rowKind)
  useEffect(() => {
    // A fleet's Contexts may prefer different versions: each one's own.
    if (rowKind) for (const c of contexts) void loadKind(c, fleet ? { group: rowKind.group, kind: rowKind.kind } : rowKind)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contexts, fleet, rowKindKey])
  const kindsReady = useCluster((s) => contexts.every((c) => kindSettled(s, c, rowKind)))

  // Feed and sort-metric changes are live; large tables apply them at a bounded rate (useLiveRows).
  // `complete`: these rows come from a full load. While a kind loads, some rows are still to come; a
  // large table may also be a moment behind its feed.
  const { rows, complete } = useLiveRows(() => {
    if (!view || !kindsReady) return { rows: noRows, complete: false }
    return { rows: computeRows(view.values(), filter, sort, columns, metricsOn ? latest(metrics) : undefined), complete: view.synced }
  }, version + metricVersion, [view, kindsReady, filter, sort.id, sort.desc, columns, metricsOn])

  // Stable while metrics don't change: a new object would rebuild the table's columns and row model.
  const tableMetrics = useMemo(() => (isPodKind || isNodeKind ? { view: metrics, nodes: isNodeKind } : undefined), [isPodKind, isNodeKind, metrics])

  const showMetrics = metricsOn && !!tableMetrics
  const kindName = p.mixedKinds ? undefined : p.kind?.kind
  const shownColumns = useMemo(
    () => viewColumns({ columns, kind: kindName, mixedKinds: p.mixedKinds, showNamespace: p.showNamespace, showContext: fleet, metrics: showMetrics, visible: p.columnKeys }),
    [columns, kindName, p.mixedKinds, p.showNamespace, fleet, showMetrics, p.columnKeys],
  )

  const total = view?.size ?? 0
  const status: FeedStatus = (kindsReady && view?.status) || 'connecting'
  const message = view?.message ?? ''

  const hidden = useCallback((sel: SelRef) => !!view?.get(resourceKey(sel)), [view])
  const cursor = useRowCursor({ rows, complete, selected: p.selected, onSelect: p.onSelect, autoSelect: p.autoSelect, focused: p.focused, hidden, filter })
  const { index: selIdx, row: selectedRow, choose } = cursor

  const { onStatus } = p
  useEffect(() => {
    onStatus?.(status, message, rows.length, total)
  }, [onStatus, status, message, rows.length, total])
  const list = listKeys({
    rows,
    cursor: selIdx,
    choose,
    scope,
    rowHeight: ROW_HEIGHT,
    filterRef,
    filter,
    clearFilter: () => tabActions.setFilter(tab.id, paneId, ''),
    labels: { next: 'Next row', prev: 'Previous row', first: 'First row', last: 'Last row', filter: 'Filter (fuzzy name, label=value, column:value)' },
  })

  useScope(scope, LEVEL.pane, p.focused && p.active)

  // ---------- Selection (rows marked for bulk actions, user-specs §7.6) ----------
  const selKey = selectionKey(tab.id, paneId)
  const marked = useMarked(selKey)
  const contentKey = p.placeholder ? null : feedsKey(p.feeds) || null
  useEffect(() => {
    // Other kind / relation / namespace: start over.
    dispatchSelection(selKey, { type: 'content', content: contentKey })
  }, [selKey, contentKey])
  useEffect(() => {
    // Live updates keep the Selection; rows deleted from the cluster drop out (once the snapshot is complete).
    if (view && complete) dispatchSelection(selKey, { type: 'prune', exists: (id) => view.get(id) !== undefined })
  }, [selKey, view, complete, version])
  const markedItems = useMemo(
    () => (view ? [...marked].map((id) => view.get(id)).filter((x): x is Summary => !!x) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [marked, view, version],
  )
  // What actions and commands run on: the cursor row and the Selection, with their protection.
  const acts = useActionTargets(selectedRow, markedItems)
  const bulk = acts.bulk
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
    choose(rows[to])
  }
  // Custom commands (US-7.8): `.` opens the run menu for the Selection, else the cursor row.
  const allCommands = useCommands((s) => s.commands)
  const runTargets = acts.targets
  // Mutations stay offered while one target is writable; read-only ones are skipped when run.
  const runnable = commandsForAny(
    allCommands,
    runTargets.map((t) => t.kind),
    acts.targetsReadOnly,
  )

  // Copy the view as Markdown (a write-up, an incident report): the columns and rows as shown, or the Selection.
  const exportKey = viewKey(tab.id, paneId)
  useViewExport(exportKey, () => {
    if (p.placeholder || !view) return undefined
    const picked = marked.size ? rows.filter((r) => marked.has(rowId(r))) : rows
    return {
      title: p.title,
      contexts,
      namespaces: p.namespaces,
      filter,
      columns: shownColumns,
      rows: picked,
      shownOf: marked.size ? rows.length : undefined,
      metric: showMetrics ? latest(metrics) : undefined,
    }
  })

  const onSort = (s: SortSpec) => p.onSort?.(s)
  const bindings: Array<BindingSpec | false> = [
    ...list.bindings,
    {
      keys: ['enter'],
      description: paneId === 'primary' ? 'Focus the Linked Panes' : 'Drill in',
      group: 'Navigation',
      handler: () => {
        if (selectedRow) p.onActivate(selectedRow)
      },
    },
    ...markKeys({ selKey, marked, ids, cursorId: selectedRow && rowId(selectedRow), move: list.move }),
    { keys: ['shift+arrowdown'], description: 'Extend the Selection down', group: 'Selection', handler: () => extend(1) },
    { keys: ['shift+arrowup'], description: 'Extend the Selection up', group: 'Selection', handler: () => extend(-1) },
    {
      keys: ['O'],
      description: 'Sort by…',
      group: 'Pane',
      handler: () => {
        ui.open({ type: 'sort', columns: shownColumns.map((c) => ({ id: c.key, title: c.title })), current: sort, onPick: onSort })
      },
    },
    {
      keys: ['M'],
      description: bulk ? `Copy the Selection as Markdown (${markedItems.length})` : 'Copy the view as Markdown',
      group: 'Pane',
      handler: () => copyViewMarkdown(exportKey),
    },
    ...actionBindings(tab, acts),
    {
      keys: ['.'],
      description: bulk ? `Run a command (${markedItems.length} selected)…` : 'Run a command…',
      group: bulk ? 'Selection' : 'Actions',
      hidden: !runnable.length,
      handler: () => {
        if (!runTargets.length) return false
        ui.open({ type: 'run-menu', tabId: tab.id, targets: runTargets })
      },
    },
  ]
  useKeys(scope, bindings)

  const kindLabel = p.kind?.kind ? p.kind.resource : 'resources'
  const denied = unreadable({
    status,
    message,
    doing: `list ${kindLabel} in ${p.kind?.namespaced === false ? 'the cluster' : scopeText(p.namespaces)}`,
    contexts,
    missing: 'Not found',
  })

  let body: React.ReactNode
  if (p.placeholder) {
    body = p.placeholder
  } else if (denied) {
    body = denied
  } else if (!complete && rows.length === 0) {
    body = <SkeletonRows />
  } else if (rows.length === 0) {
    body = (
      <EmptyState title={filter ? `No ${kindLabel} match “${filter}”` : p.emptyText}>
        {filter ? (
          <span>
            {parsedFilter.unknown.length ? `No column named ${parsedFilter.unknown.map((u) => `“${u}”`).join(', ')}. ` : ''}
            Esc clears the filter{isLabelFilter(parsedFilter.text) ? ' (label selector)' : ''}.
          </span>
        ) : null}
      </EmptyState>
    )
  } else {
    body = (
      <ResourceTable
        rows={rows}
        columns={shownColumns}
        kind={kindName}
        scope={tab.namespaces}
        selectedKey={selectedRow ? rowId(selectedRow) : undefined}
        focused={p.focused}
        sort={sort}
        onSort={onSort}
        onRowClick={(s, _i, mods) => {
          tabActions.focus(tab.id, paneId)
          if (mods.toggle) dispatchSelection(selKey, { type: 'toggle', id: rowId(s) })
          else if (mods.range && selectedRow) dispatchSelection(selKey, { type: 'extend', rows: ids(), from: rowId(selectedRow), to: rowId(s) })
          choose(s)
        }}
        marked={marked}
        onRowActivate={(s) => p.onActivate(s)}
        changedAt={view?.changedAt ?? noChange}
        metrics={tableMetrics}
        filter={filter}
        dimmed={status === 'reconnecting'}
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
      {fleet && view && <FleetStrip members={view.members} />}
      {bulk && (
        <SelectionBar
          count={markedItems.length}
          hidden={hiddenMarked}
          actions={acts.bulkActions}
          readOnly={acts.markedReadOnly}
          onAction={(id) => runBulkAction(id, tab, markedItems)}
          onClear={() => dispatchSelection(selKey, { type: 'clear' })}
        />
      )}
      {!p.placeholder && !!view?.notices.length && <Notices items={view.notices} />}
      <div className="relative min-h-0 flex-1">{body}</div>
    </div>
  )
}

const noChange = () => undefined

/** What the rows below may lack: a kind that can't be listed must not read as "there is none". */
function Notices({ items }: { items: readonly string[] }) {
  return (
    <ul role="status" className="max-h-16 shrink-0 overflow-y-auto border-b border-border bg-warning/8 px-3 py-1 text-xs text-warning">
      {items.map((n) => (
        <li key={n} className="flex items-center gap-1.5">
          <AlertTriangle className="size-3 shrink-0" />
          <span className="min-w-0 break-words">{n}</span>
        </li>
      ))}
    </ul>
  )
}
