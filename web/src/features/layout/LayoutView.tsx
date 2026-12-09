import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { create } from '@bufbuild/protobuf'
import { WatchRequestSchema, type LayoutNode, type LayoutPane } from '@/gen/ketui/v1/services_pb'
import type { Kind, RelationInfo, Summary } from '@/gen/ketui/v1/types_pb'
import { cn } from '@/lib/utils'
import { isPod, kindKey, kindLabel, resourceKey, sameKind, summaryKey, toKindRef, type KindId } from '@/lib/k8s'
import { Split } from '@/components/Split'
import { feedKey, findSummaryInFeeds, useFeedItem, type FeedSpec } from '@/store/feed'
import { useCluster } from '@/store/cluster'
import { setPaneStatus } from '@/store/status'
import { tabActions, type DockKind, type DockOpts, type DockPane, type SelRef, type SortSpec, type Tab } from '@/store/tabs'
import type { FeedStatus } from '@/store/feedReducer'
import { dockLoaders } from '@/features/dock/loaders'
import { refFromSel, selFromSummary } from '@/features/actions/navigate'
import { ResourceTitle, Spinner } from '@/features/editor/common'
import { ContainersPane } from '@/features/panes/ContainersPane'
import { ResourcePane } from '@/features/panes/ResourcePane'
import { ProblemsPane } from '@/features/problems/ProblemsPane'
import { TimelinePane } from '@/features/timeline/TimelinePane'
import { findProblemSummary } from '@/features/problems/store'
import { columnKeyOf, tableIdOf } from '@/features/table/columns'
import { defaultSort } from '@/features/table/rows'
import { PaneBoundary } from '@/features/dock/Dock'
import type { EffectiveLayout } from './state'
import { paneKey, tweakLayout } from './state'
import { effectiveSource, findPane, leaves, paneOf, setSizes, setSort, splitOf, dirOf, sourceChain, type Path, type LayoutIssue } from './tree'
import { fitsView, paneTitle, viewHint } from './views'
import { EditOverlay } from './EditMode'
import { LayoutBadge } from './LayoutMenu'

const LogsPane = lazy(dockLoaders.logs)
const YamlPane = lazy(dockLoaders.yaml)
const DescribePane = lazy(dockLoaders.describe)
const GraphPane = lazy(dockLoaders.graph)
const MetricsView = lazy(() => import('./MetricsView'))

export interface LayoutCtx {
  tab: Tab
  active: boolean
  root: LayoutNode
  /** Layout in effect (undefined while the Problems view has no selection). */
  eff?: EffectiveLayout
  kinds: Kind[] | undefined
  layoutKind?: KindId
  problemsMode: boolean
  /** The Timeline view replaces the Primary Pane, like the Problems view. */
  timelineMode: boolean
  editing: boolean
  issues: LayoutIssue[]
  /** Item of the Primary Pane's selection (feed or problem), for Containers / Metrics following it. */
  primaryItem?: Summary
  /** The Primary Pane's watches (one per Context in a fleet Tab). */
  primaryFeeds: FeedSpec[]
}

const Ctx = createContext<LayoutCtx | null>(null)
function useCtx(): LayoutCtx {
  const c = useContext(Ctx)
  if (!c) throw new Error('LayoutView context missing')
  return c
}

/** Renders a Layout tree as nested resizable splits (technical-specs §8.4.1). */
export function LayoutView(props: LayoutCtx) {
  return (
    <Ctx.Provider value={props}>
      <NodeView node={props.root} path={[]} />
    </Ctx.Provider>
  )
}

function NodeView({ node, path }: { node: LayoutNode; path: Path }) {
  const { tab, editing } = useCtx()
  const s = splitOf(node)
  const onCommit = useCallback(
    (sizes: number[]) => {
      const pct = sizes.map((x) => x * 100)
      if (editing) tabActions.updateEdit(tab.id, (e) => ({ root: setSizes(e.root, path, pct) }))
      else tweakLayout(tab.id, (r) => setSizes(r, path, pct))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab.id, editing, path.join('.')],
  )
  const p = paneOf(node)
  if (p) return <Leaf pane={p} />
  if (!s) return null
  return (
    <Split direction={dirOf(s) === 'row' ? 'horizontal' : 'vertical'} sizes={s.sizes.map((x) => x / 100)} onCommit={onCommit} className="h-full" min={0.06}>
      {s.children.map((c, i) => (
        <NodeView key={paneOf(c)?.id ?? `s${i}`} node={c} path={[...path, i]} />
      ))}
    </Split>
  )
}

// ---------- input resolution ----------

interface Input {
  sel?: SelRef
  /** The input doesn't fit this view: show `hint`. */
  hint?: string
}

/**
 * A Pane's input: the selection of its effective source. Until that source is engaged (focused,
 * or followed by the focused Pane) or while its selection doesn't fit this view, the input falls
 * back along the source chain to the Primary Pane, so moving focus back to the Primary Pane goes
 * back to its resource (US-5.3).
 */
function resolveInput(ctx: LayoutCtx, p: LayoutPane, relations: Record<string, RelationInfo[]>): Input {
  const { tab, root } = ctx
  const focusPane = leaves(root).find((x) => paneKey(x) === tab.focus)
  const engaged = new Set<string>()
  if (focusPane) {
    engaged.add(focusPane.id)
    for (const id of sourceChain(root, focusPane.id)) engaged.add(id)
  }
  let src = effectiveSource(root, p.id)
  const seen = new Set<string>([p.id])
  while (src && !seen.has(src)) {
    seen.add(src)
    const sp = findPane(root, src)
    if (!sp) break
    if (sp.view === 'primary') break
    const sel = tab.selection[paneKey(sp)]
    if (engaged.has(sp.id) && sel && fitsView(p, sel.kind, relations)) return { sel: forView(p, sel) }
    src = effectiveSource(root, src)
  }
  const sel = tab.selection.primary
  if (!sel?.uid && !sel?.name) return {}
  if (!fitsView(p, sel.kind, relations)) return { sel, hint: viewHint(p, sel.kind) }
  return { sel: forView(p, sel) }
}

/** A container selection drives logs; every other view takes the pod itself. */
function forView(p: LayoutPane, sel: SelRef): SelRef {
  if (sel.container === undefined || p.view === 'logs') return sel
  const { container: _c, ...pod } = sel
  void _c
  return pod
}

function useDebounced<T>(value: T, key: string, ms: number): T {
  const [v, setV] = useState(value)
  const [k, setK] = useState(key)
  useEffect(() => {
    if (key === k) return
    const t = setTimeout(() => {
      setV(value)
      setK(key)
    }, ms)
    return () => clearTimeout(t)
  }, [key, k, value, ms])
  return key === k ? value : v
}

// ---------- leaves ----------

function Leaf({ pane }: { pane: LayoutPane }) {
  const ctx = useCtx()
  const { tab, editing } = ctx
  const key = paneKey(pane)
  const focused = editing ? tab.edit?.focus === pane.id : tab.focus === key
  return (
    <div className="relative h-full min-h-0 min-w-0" data-layout-pane={pane.id}>
      <PaneBoundary>
        <LeafContent pane={pane} paneKeyId={key} focused={focused && !editing} />
      </PaneBoundary>
      {editing && <EditOverlay tab={tab} pane={pane} focused={focused} />}
    </div>
  )
}

function LeafContent({ pane, paneKeyId, focused }: { pane: LayoutPane; paneKeyId: string; focused: boolean }) {
  const ctx = useCtx()
  const relations = useCluster((s) => s.relations)
  if (pane.view === 'primary') return <PrimaryLeaf pane={pane} focused={focused} />
  if (!['relation', 'containers', 'logs', 'yaml', 'describe', 'graph', 'metrics'].includes(pane.view)) {
    return (
      <LeafFrame title={pane.view ? pane.view : 'New Pane'} focused={focused} paneKeyId={paneKeyId}>
        <Hint>{pane.view ? `Unknown view “${pane.view}”` : 'Choose a view'}</Hint>
      </LeafFrame>
    )
  }
  const input = resolveInput(ctx, pane, relations)
  const sourceInfos = input.sel ? relations[kindKey(input.sel.kind)] : undefined
  const title = paneTitle(pane, sourceInfos)
  if (pane.view === 'relation') return <RelationLeaf pane={pane} paneKeyId={paneKeyId} title={title} input={input} focused={focused} />
  if (pane.view === 'containers') return <ContainersLeaf paneKeyId={paneKeyId} title={title} input={input} focused={focused} />
  return <ToolLeaf pane={pane} paneKeyId={paneKeyId} title={title} input={input} focused={focused} />
}

/** Layout-backed sort of a table Pane, read from and written to the Layout (draft). */
function useLayoutSort(pane: LayoutPane, kind: Kind | undefined): { sort: SortSpec; onSort: (s: SortSpec) => void } {
  const { tab } = useCtx()
  const columns = kind?.columns ?? []
  const sort: SortSpec = pane.sort?.column ? { id: tableIdOf(pane.sort.column, columns), desc: pane.sort.desc } : defaultSort(kind?.kind ?? '', columns)
  const onSort = (s: SortSpec) => tweakLayout(tab.id, (r) => setSort(r, pane.id, { column: columnKeyOf(s.id), desc: s.desc }))
  return { sort, onSort }
}

function PrimaryLeaf({ pane, focused }: { pane: LayoutPane; focused: boolean }) {
  const ctx = useCtx()
  const { tab, active, kinds, root, eff } = ctx
  const primaryKind = kinds?.find((x) => sameKind(x, tab.primary.kind))
  const primaryNs = tab.overrides.primary?.namespaces ?? tab.namespaces
  const { sort, onSort } = useLayoutSort(pane, primaryKind)
  const onStatus = useCallback((status: FeedStatus, message: string, shown: number, total: number) => setPaneStatus(tab.id, { status, message, shown, total }), [tab.id])
  const onSelect = useCallback((sel: SelRef | undefined) => tabActions.select(tab.id, 'primary', sel), [tab.id])
  if (ctx.problemsMode) return <ProblemsPane tab={tab} focused={focused} active={active} />
  if (ctx.timelineMode) return <TimelinePane tab={tab} focused={focused} active={active} />
  const showNs = (primaryKind?.namespaced ?? true) && primaryNs.length !== 1
  // Enter: focus the first Pane following the Primary Pane.
  const next = leaves(root).find((x) => x.view !== 'primary' && effectiveSource(root, x.id) === pane.id) ?? leaves(root).find((x) => x.view !== 'primary')
  return (
    <ResourcePane
      tab={tab}
      paneId="primary"
      title={primaryKind ? kindLabel(primaryKind) : kindLabel(tab.primary.kind)}
      feeds={ctx.primaryFeeds}
      kind={primaryKind}
      mixedKinds={false}
      showNamespace={showNs}
      focused={focused}
      active={active}
      selected={tab.selection.primary}
      onSelect={onSelect}
      onActivate={() => next && tabActions.focus(tab.id, paneKey(next))}
      autoSelect
      overrideNs={tab.overrides.primary?.namespaces}
      namespaces={primaryNs}
      emptyText={`No ${primaryKind?.resource ?? kindLabel(tab.primary.kind).toLowerCase()} in ${primaryKind?.namespaced === false || !primaryNs.length ? 'the cluster' : primaryNs.join(', ')}`}
      onStatus={onStatus}
      columnKeys={pane.columns}
      sort={sort}
      onSort={onSort}
      defaultFilter={pane.filter}
      headerExtra={eff && <LayoutBadge tabId={tab.id} eff={eff} />}
    />
  )
}

function Hint({ children }: { children: ReactNode }) {
  return <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-subtle">{children}</div>
}

function targetKindFor(kinds: Kind[] | undefined, relations: Record<string, RelationInfo[]>, relation: string, from: SelRef | undefined): Kind | undefined {
  if (!from) return undefined
  const find = (k: { group: string; kind: string }) => kinds?.find((x) => sameKind(x, k))
  const rel = relations[kindKey(from.kind)]?.find((r) => r.name === relation)
  if (rel?.target?.kind) return find(rel.target)
  if (relation === 'events') return find({ group: '', kind: 'Event' })
  if (relation === 'pods') return find({ group: '', kind: 'Pod' })
  return undefined
}

function RelationLeaf({ pane, paneKeyId, title, input, focused }: { pane: LayoutPane; paneKeyId: string; title: string; input: Input; focused: boolean }) {
  const { tab, active, kinds } = useCtx()
  const relations = useCluster((s) => s.relations)
  const source = input.hint ? undefined : input.sel
  const kind = targetKindFor(kinds, relations, pane.relation, source)
  const key = source
    ? feedKey({ context: source.context, namespaces: [], selector: { related: { from: source.uid || `${source.namespace}/${source.name}`, kind: kindKey(source.kind), relation: pane.relation } } })
    : null
  // Relations never cross Contexts: the watch runs in the source's Context.
  const feeds = useMemo<FeedSpec[]>(
    () =>
      source && key
        ? [
            {
              key,
              context: source.context,
              make: () => create(WatchRequestSchema, { context: source.context, namespaces: [], selector: { case: 'related', value: { from: refFromSel(source), relation: pane.relation } } }),
            },
          ]
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  )
  const onSelect = useCallback((sel: SelRef | undefined) => tabActions.select(tab.id, paneKeyId, sel), [tab.id, paneKeyId])
  const onActivate = useCallback((s: Summary) => tabActions.drillIn(tab.id, selFromSummary(s)), [tab.id])
  const { sort, onSort } = useLayoutSort(pane, kind)
  const isEvents = pane.relation === 'events'
  return (
    <ResourcePane
      tab={tab}
      paneId={paneKeyId}
      title={title}
      subtitle={source ? `${source.kind.kind.toLowerCase()}/${source.name}` : undefined}
      feeds={feeds}
      kind={kind}
      mixedKinds={!kind}
      showNamespace={false}
      focused={focused}
      active={active}
      selected={tab.selection[paneKeyId]}
      onSelect={onSelect}
      onActivate={onActivate}
      autoSelect={false}
      namespaces={[]}
      emptyText={isEvents ? 'No events' : `No ${title.toLowerCase()}`}
      placeholder={source ? undefined : <Hint>{input.hint ?? 'Select a resource'}</Hint>}
      columnKeys={pane.columns}
      sort={sort}
      onSort={onSort}
      defaultFilter={pane.filter}
    />
  )
}

/** Summary of a pod for the Containers / Metrics views: from the pods watch of its namespace (shared with a Pods Primary Pane). */
function usePodSummary(sel: SelRef | undefined): Summary | undefined {
  const pod = sel && isPod(sel.kind) ? sel : undefined
  const context = pod?.context ?? ''
  const key = pod ? feedKey({ context, namespaces: [pod.namespace], selector: { kind: kindKey(pod.kind) } }) : null
  const make = useCallback(
    () => create(WatchRequestSchema, { context, namespaces: pod ? [pod.namespace] : [], selector: { case: 'kind', value: { kind: toKindRef(pod?.kind ?? { group: '', version: 'v1', kind: 'Pod' }) } } }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  )
  const item = useFeedItem(key, make, pod)
  return item ?? findProblemSummary(pod)
}

function ContainersLeaf({ paneKeyId, title, input, focused }: { paneKeyId: string; title: string; input: Input; focused: boolean }) {
  const { tab, active } = useCtx()
  const pod = usePodSummary(input.hint ? undefined : input.sel)
  if (input.hint || !input.sel) {
    return (
      <LeafFrame title={title} focused={focused} paneKeyId={paneKeyId}>
        <Hint>{input.hint ?? 'Select a pod'}</Hint>
      </LeafFrame>
    )
  }
  return <ContainersPane tab={tab} paneKey={paneKeyId} title={title} pod={pod} focused={focused} active={active} />
}

/** Common frame of the non-table views: pane-frame + the h-8 header with the focus colour. */
function LeafFrame({ title, subtitle, focused, paneKeyId, children }: { title: string; subtitle?: ReactNode; focused: boolean; paneKeyId: string; children: ReactNode }) {
  const { tab } = useCtx()
  return (
    <div className={cn('pane-frame flex h-full min-h-0 min-w-0 flex-col bg-bg', focused && 'pane-focused')} onMouseDown={() => tabActions.focus(tab.id, paneKeyId)}>
      <div className={cn('flex h-8 shrink-0 items-center gap-2 border-b border-border px-3', focused ? 'bg-pane-focus-header' : 'bg-bg-subtle')}>
        <span className={cn('size-1.5 shrink-0 rounded-full transition-colors', focused ? 'bg-accent' : 'bg-transparent')} />
        <span className={cn('truncate text-sm font-semibold tracking-[-0.01em]', focused ? 'text-accent' : 'text-fg-muted')}>{title}</span>
        {subtitle}
      </div>
      <div className="relative min-h-0 flex-1">{children}</div>
    </div>
  )
}

const TOOL_TYPE: Record<string, DockKind> = { logs: 'logs', yaml: 'yaml', describe: 'describe', graph: 'graph' }

/** logs / yaml / describe / graph / metrics: the dock's components fed by the Pane's input. */
function ToolLeaf({ pane, paneKeyId, title, input, focused }: { pane: LayoutPane; paneKeyId: string; title: string; input: Input; focused: boolean }) {
  const { tab, active, primaryItem } = useCtx()
  const raw = input.hint ? undefined : input.sel
  const rawKey = raw ? `${raw.context}|${raw.uid}|${raw.name}|${raw.container ?? ''}` : ''
  // Logs wait for the cursor to rest (300ms) so scrolling through pods doesn't open a stream per pod.
  const sel = useDebounced(raw, rawKey, pane.view === 'logs' ? 300 : 0)
  // Graph re-rooting and the logs container menu are local to the Pane, reset when the input changes.
  const [local, setLocal] = useState<{ key: string; opts: Partial<DockOpts>; target?: SelRef }>({ key: '', opts: {} })
  const selKey = sel ? `${sel.context}|${sel.uid}|${sel.name}|${sel.container ?? ''}` : ''
  const mine = local.key === selKey ? local : { key: selKey, opts: {} as Partial<DockOpts>, target: undefined }
  const target = mine.target ?? sel
  const dockPane: DockPane | undefined = useMemo(() => {
    if (!target || pane.view === 'metrics') return undefined
    const opts: DockOpts = { ...(sel?.container ? { container: sel.container } : {}), ...mine.opts }
    const { container: _c, ...plain } = target
    void _c
    return { id: `L${tab.id}:${pane.id}`, type: TOOL_TYPE[pane.view], target: plain, opts }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, pane.id, pane.view, target?.context, target?.uid, target?.name, sel?.container, JSON.stringify(mine.opts)])
  const pod = usePodSummary(pane.view === 'metrics' ? sel : undefined)
  const summary = pod ?? (sel && ctxPrimaryMatch(primaryItem, sel)) ?? (pane.view === 'metrics' ? findSummaryInFeeds(sel) : undefined)
  const onUpdate = useCallback((opts: Partial<DockOpts>, t?: SelRef) => setLocal((l) => ({ key: selKey, opts: { ...(l.key === selKey ? l.opts : {}), ...opts }, target: t ?? (l.key === selKey ? l.target : undefined) })), [selKey])

  const subtitle = target ? <span className="mono min-w-0 truncate text-xs text-fg-subtle">{`${target.kind.kind.toLowerCase()}/${target.name}${sel?.container ? ` · ${sel.container}` : ''}`}</span> : undefined
  let body: ReactNode
  if (!target) body = <Hint>{input.hint ?? (raw ? 'Waiting…' : 'Select a resource')}</Hint>
  else if (pane.view === 'metrics') body = <MetricsView target={target} summary={summary} active={active} />
  else if (dockPane) {
    const C = { logs: LogsPane, yaml: YamlPane, describe: DescribePane, graph: GraphPane }[pane.view as 'logs' | 'yaml' | 'describe' | 'graph']
    body = <C tab={tab} pane={dockPane} focused={focused && active} visible={active} onClose={() => {}} onUpdate={onUpdate} focusKey={paneKeyId} />
  }
  return (
    <LeafFrame title={title} subtitle={subtitle} focused={focused} paneKeyId={paneKeyId}>
      <Suspense fallback={target ? <LoadingTarget target={target} /> : <Spinner />}>{body}</Suspense>
    </LeafFrame>
  )
}

function ctxPrimaryMatch(item: Summary | undefined, sel: SelRef): Summary | undefined {
  return item && summaryKey(item) === resourceKey(sel) ? item : undefined
}

function LoadingTarget({ target }: { target: SelRef }) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 items-center border-b border-border px-2.5">
        <ResourceTitle target={target} />
      </div>
      <Spinner />
    </div>
  )
}

