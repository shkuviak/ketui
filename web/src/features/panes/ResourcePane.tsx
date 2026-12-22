import { useEffect, useMemo, useRef } from 'react'
import { AlertTriangle, KeyRound, Lock, SearchX, WifiOff } from 'lucide-react'
import type { Column, Kind, Summary } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope, type BindingSpec } from '@/keys/keys'
import { feedsKey, useFeeds, type FeedSpec } from '@/store/feed'
import { useMetrics } from '@/store/metrics'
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
import { selFromSummary } from '@/features/actions/navigate'
import { useActionTargets } from '@/features/actions/targets'
import { FleetStrip } from './FleetStrip'
import { useLiveRows } from '@/features/table/useLiveRows'
import { commandsForAny, useCommands } from '@/store/commands'
import { PaneHeader } from './PaneHeader'
import { BackTrail } from '@/features/panes/BackTrail'
import { viewColumns, withExtraColumns } from '@/features/table/columns'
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
  if (!sel || s.ref?.context !== sel.context) return false
  if (sel.uid && s.ref?.uid) return s.ref.uid === sel.uid
  return s.ref?.name === sel.name && (s.ref?.namespace ?? '') === sel.namespace && sameKind(s.ref?.kind, sel.kind)
}

const genericColumns: Column[] = []
const noRows: Summary[] = []

export function ResourcePane(p: ResourcePaneProps) {
  const { tab, paneId } = p
  const view = useFeeds(p.feeds)
  const version = view?.version ?? 0
  const scope = `pane:${tab.id}:${paneId}`
  const filterRef = useRef<HTMLInputElement>(null)
  const lastIdx = useRef(0)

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
    const metric = metricsOn
      ? (s: Summary, which: 'cpu' | 'mem') => {
          const ser = metrics.series(s.ref?.context ?? '', s.ref?.namespace ?? '', s.ref?.name ?? '')
          const arr = which === 'cpu' ? ser?.cpu : ser?.mem
          return arr?.length ? arr[arr.length - 1] : -1
        }
      : undefined
    return { rows: computeRows(view.values(), filter, sort, columns, metric), complete: view.synced }
  }, version + metricVersion, [view, kindsReady, filter, sort.id, sort.desc, columns, metricsOn])

  // Stable while metrics don't change: a new object would rebuild the table's columns and row model.
  const tableMetrics = useMemo(() => (isPodKind || isNodeKind ? { view: metrics, nodes: isNodeKind } : undefined), [isPodKind, isNodeKind, metrics])

  const total = view?.size ?? 0
  const status: FeedStatus = (kindsReady && view?.status) || 'connecting'
  const message = view?.message ?? ''

  // Row index by key, built once per row set: moving the cursor is O(1). A selection by name (drill-in
  // before the uid is known) falls back to a scan.
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [rowId(r), i])), [rows])
  const selIdx = useMemo(() => {
    const sel = p.selected
    if (!sel) return -1
    const i = sel.uid ? indexOf.get(resourceKey(sel)) : undefined
    return i ?? rows.findIndex((r) => matchSel(r, sel))
  }, [rows, indexOf, p.selected])
  if (selIdx >= 0) lastIdx.current = selIdx
  const selectedRow = selIdx >= 0 ? rows[selIdx] : undefined

  // Keep the selection valid: fill in uid, fall back to a neighbour when the row vanished.
  const { onSelect, autoSelect, focused } = p
  // The row the cursor was put on before every row was there: it follows the first row until the
  // load is complete, unless the user takes over (`choose`, or by leaving the Pane).
  const provisional = useRef<string | null>(null)
  useEffect(() => {
    if (selectedRow) {
      const follows = focused && provisional.current === rowId(selectedRow)
      const cursor = follows ? rows[0] : selectedRow
      provisional.current = follows && !complete ? rowId(cursor) : null
      if (cursor !== selectedRow || (p.selected && !p.selected.uid && cursor.ref?.uid)) onSelect(selFromSummary(cursor))
      return
    }
    if (!rows.length) {
      if (complete && p.selected && autoSelect && !filter) onSelect(undefined)
      return
    }
    const hidden = !!view?.get(resourceKey(p.selected)) // by the filter
    if (!complete && p.selected && !hidden) return // its row may still arrive
    if (!autoSelect && !focused) return
    const cursor = rows[complete ? clamp(lastIdx.current, 0, rows.length - 1) : 0]
    provisional.current = complete ? null : rowId(cursor)
    onSelect(selFromSummary(cursor))
  }, [selectedRow, rows, complete, view, autoSelect, focused, p.selected, onSelect, filter])
  /** Puts the cursor where the user asks. */
  const choose = (s: Summary) => {
    provisional.current = null
    onSelect(selFromSummary(s))
  }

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
    choose(rows[n])
  }
  const page = () => {
    const el = document.querySelector(`[data-pane="${scope}"] [role=grid]`)
    return Math.max(1, Math.floor(((el?.clientHeight ?? 400) - ROW_HEIGHT) / ROW_HEIGHT) - 1)
  }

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
    const metric = metricsOn && tableMetrics
      ? (s: Summary, which: 'cpu' | 'mem') => {
          const ser = metrics.series(s.ref?.context ?? '', s.ref?.namespace ?? '', s.ref?.name ?? '')
          const arr = which === 'cpu' ? ser?.cpu : ser?.mem
          return arr?.length ? arr[arr.length - 1] : undefined
        }
      : undefined
    const picked = marked.size ? rows.filter((r) => marked.has(rowId(r))) : rows
    return {
      title: p.title,
      contexts,
      namespaces: p.namespaces,
      filter,
      columns: viewColumns({
        columns,
        kind: p.mixedKinds ? undefined : p.kind?.kind,
        mixedKinds: p.mixedKinds,
        showNamespace: p.showNamespace,
        showContext: fleet,
        metrics: !!metric,
        visible: p.columnKeys,
      }),
      rows: picked,
      shownOf: marked.size ? rows.length : undefined,
      metric,
    }
  })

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
      description: 'Filter (fuzzy name, label=value, column:value)',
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
      <EmptyState icon={<KeyRound className="size-4" />} tone="error" title={`Credentials for ${contexts.join(', ')} are expired or invalid`}>
        {message || 'Re-run your cluster login (for example your OIDC / cloud CLI login), then KETUI reconnects by itself.'}
      </EmptyState>
    )
  } else if (status === 'notfound') {
    body = (
      <EmptyState icon={<SearchX className="size-4" />} title="Not found">
        {message || 'The resource no longer exists.'}
      </EmptyState>
    )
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
        columns={columns}
        kind={p.mixedKinds ? undefined : p.kind?.kind}
        mixedKinds={p.mixedKinds}
        showNamespace={p.showNamespace}
        showContext={fleet}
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

