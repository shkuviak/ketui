import { useCallback, useEffect, useMemo } from 'react'
import { create } from '@bufbuild/protobuf'
import { KeyRound, PlugZap, WifiOff } from 'lucide-react'
import { ConnectionState, WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import type { Kind, Summary } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { isPod, kindKey, kindLabel, sameKind, toKindRef } from '@/lib/k8s'
import { feedKey, useFeedItem } from '@/store/feed'
import { layoutFor, loadKinds, loadRelations, useCluster } from '@/store/cluster'
import { setPaneStatus } from '@/store/status'
import { tabActions, type PaneId, type SelRef, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { Split } from '@/components/Split'
import { Button } from '@/components/ui/button'
import { Dock } from '@/features/dock/Dock'
import { refFromSel, selFromSummary } from '@/features/actions/navigate'
import { ContainersPane } from './ContainersPane'
import { ResourcePane } from './ResourcePane'
import { isProblems } from '@/features/problems/problems'
import { ProblemsPane } from '@/features/problems/ProblemsPane'
import { useProblems } from '@/features/problems/store'
import type { FeedStatus } from '@/store/feedReducer'

interface LinkedDef {
  type: 'relation' | 'containers'
  relation: string
  title: string
  /** Selecting a row here drives the Linked Panes after it (LayoutPane.drives_next). */
  drivesNext: boolean
}

export function TabView({ tab, active }: { tab: Tab; active: boolean }) {
  const kinds = useCluster((s) => s.kinds[tab.context])
  const layouts = useCluster((s) => s.layouts)
  const relationsCache = useCluster((s) => s.relations)
  const ctx = useCluster((s) => s.contexts.find((c) => c.name === tab.context))
  const contextsLoaded = useCluster((s) => s.contextsLoaded)

  useEffect(() => {
    void loadKinds(tab.context)
  }, [tab.context])

  const findKind = useCallback((k: { group: string; kind: string } | undefined) => (k ? kinds?.find((x) => sameKind(x, k)) : undefined), [kinds])
  const primaryKind = findKind(tab.primary.kind)
  // The Problems view replaces the Primary Pane; its selection drives the Linked Panes (features/problems).
  const problemsMode = isProblems(tab.primary.kind)

  // ---------- Primary Pane ----------
  const primaryNs = tab.overrides['0']?.namespaces ?? tab.namespaces
  const primaryKey = problemsMode ? null : feedKey({ context: tab.context, namespaces: primaryNs, selector: { kind: kindKey(tab.primary.kind) } })
  const makePrimary = useCallback(
    () => create(WatchRequestSchema, { context: tab.context, namespaces: primaryNs, selector: { case: 'kind', value: { kind: toKindRef(tab.primary.kind) } } }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [primaryKey],
  )
  const primarySel = tab.selection.primary
  const feedItem = useFeedItem(primaryKey, makePrimary, primarySel?.uid)
  const problems = useProblems(problemsMode ? tab.context : null, tab.namespaces)
  const primaryItem = problemsMode ? problems.problems.find((p) => p.summary?.ref?.uid === primarySel?.uid)?.summary : feedItem

  // ---------- Linked Panes ----------
  const layoutKind = problemsMode ? primarySel?.kind : tab.primary.kind
  const layout = layoutKind ? layoutFor(layouts, layoutKind) : undefined
  const linkedDefs: LinkedDef[] = useMemo(() => {
    const defs: LinkedDef[] = []
    if (isPod(layoutKind)) defs.push({ type: 'containers', relation: '', title: 'Containers', drivesNext: false })
    for (const p of layout?.panes ?? []) defs.push({ type: 'relation', relation: p.relation, title: p.title || p.relation, drivesNext: p.drivesNext })
    return defs
  }, [layout, layoutKind])

  // Relations of the source kinds, for the Linked Panes' column definitions.
  const focusIdx = tab.focus.startsWith('linked:') ? Number(tab.focus.slice(7)) : 0
  const focusSel = focusIdx ? tab.selection[tab.focus] : undefined
  useEffect(() => {
    if (layoutKind) void loadRelations(layoutKind)
    if (focusSel) void loadRelations(focusSel.kind)
  }, [layoutKind, focusSel])

  // Guard only: a pane whose Relation is known not to exist for the selected row's kind (e.g. `pv`
  // after selecting a Pod) keeps following the Primary Pane instead of erroring.
  const knownNotToApply = (relation: string, sel: SelRef) => {
    const rels = relationsCache[kindKey(sel.kind)]
    return !!rels && !rels.some((r) => r.name === relation)
  }

  /**
   * Source resource of Linked Pane i (1-based): selection chains from the focused Linked Pane when
   * its Layout pane drives the next ones (`drives_next`, from the Backend's Layouts) (US-5.3).
   */
  const sourceOf = (i: number): SelRef | undefined => {
    const def = linkedDefs[i - 1]
    if (focusIdx && focusIdx < i && focusSel && def.type === 'relation' && linkedDefs[focusIdx - 1]?.drivesNext && !knownNotToApply(def.relation, focusSel)) return focusSel
    return primarySel?.uid ? primarySel : undefined
  }

  const targetKindFor = (relation: string, from: SelRef | undefined): Kind | undefined => {
    if (!from) return undefined
    const rel = relationsCache[kindKey(from.kind)]?.find((r) => r.name === relation)
    if (rel?.target?.kind) return findKind(rel.target)
    if (relation === 'events') return findKind({ group: '', kind: 'Event' })
    if (relation === 'pods') return findKind({ group: '', kind: 'Pod' })
    return undefined
  }

  // ---------- keys (Tab scope) ----------
  const order: PaneId[] = ['primary', ...linkedDefs.map((_, i) => `linked:${i + 1}` as PaneId), ...(tab.dock.panes.length ? (['dock'] as PaneId[]) : [])]
  const cycleFocus = (d: number) => {
    const i = Math.max(0, order.indexOf(tab.focus))
    tabActions.focus(tab.id, order[(i + d + order.length) % order.length])
  }
  const tabScope = `tab:${tab.id}`
  useScope(tabScope, LEVEL.tab, active)
  useKeys(tabScope, [
    { keys: ['tab'], description: 'Focus next Pane', group: 'Navigation', handler: () => cycleFocus(1) },
    { keys: ['shift+tab'], description: 'Focus previous Pane', group: 'Navigation', handler: () => cycleFocus(-1) },
    {
      keys: ['escape', 'backspace'],
      description: 'Back (drill-in history)',
      group: 'Navigation',
      handler: () => {
        if (tab.focus !== 'primary') {
          tabActions.focus(tab.id, 'primary')
          return
        }
        return tabActions.back(tab.id)
      },
    },
    { keys: ['n'], description: 'Namespace picker', group: 'Tab', handler: () => ui.open({ type: 'namespaces' }) },
  ])

  const onPrimaryStatus = useCallback(
    (status: FeedStatus, message: string, shown: number, total: number) => setPaneStatus(tab.id, { status, message, shown, total }),
    [tab.id],
  )
  const onPrimarySelect = useCallback((sel: SelRef | undefined) => tabActions.select(tab.id, 'primary', sel), [tab.id])

  // ---------- context-level problems ----------
  if (contextsLoaded && !ctx) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="max-w-sm text-center">
          <div className="mx-auto mb-3 flex size-9 items-center justify-center rounded-full bg-error/10 text-error">
            <PlugZap className="size-4" />
          </div>
          <div className="text-sm font-semibold">Context “{tab.context}” no longer exists</div>
          <div className="mt-1 text-xs text-fg-muted">It was removed from your kubeconfig. Pick another Context for this Tab.</div>
          <Button className="mt-4" variant="accent" onClick={() => ui.open({ type: 'context', mode: 'switch' })}>
            Choose another Context
          </Button>
        </div>
      </div>
    )
  }

  const banner =
    ctx?.state === ConnectionState.AUTH_ERROR ? (
      <Banner tone="error" icon={<KeyRound className="size-3.5" />}>
        Credentials for <b className="font-semibold">{tab.context}</b> expired or are invalid{ctx.error ? `: ${ctx.error}` : ''}. Re-run your login; KETUI reconnects by itself.
      </Banner>
    ) : ctx?.state === ConnectionState.DEGRADED ? (
      <Banner tone="warning" icon={<WifiOff className="size-3.5" />}>
        Cluster <b className="font-semibold">{tab.context}</b> is unreachable{ctx.error ? ` (${ctx.error})` : ''}. Showing the last known data; reconnecting…
      </Banner>
    ) : null

  const showNs = (primaryKind?.namespaced ?? true) && primaryNs.length !== 1
  const layoutKey = kindKey(tab.primary.kind)

  const primary = problemsMode ? (
    <ProblemsPane tab={tab} focused={tab.focus === 'primary'} active={active} />
  ) : (
    <ResourcePane
      tab={tab}
      paneId="primary"
      title={primaryKind ? kindLabel(primaryKind) : kindLabel(tab.primary.kind)}
      watchKey={primaryKey}
      makeRequest={makePrimary}
      kind={primaryKind}
      mixedKinds={false}
      showNamespace={showNs}
      focused={tab.focus === 'primary'}
      active={active}
      selected={primarySel}
      onSelect={onPrimarySelect}
      onActivate={() => linkedDefs.length && tabActions.focus(tab.id, 'linked:1')}
      autoSelect
      overrideNs={tab.overrides['0']?.namespaces}
      namespaces={primaryNs}
      emptyText={`No ${primaryKind?.resource ?? kindLabel(tab.primary.kind).toLowerCase()} in ${primaryKind?.namespaced === false || !primaryNs.length ? 'the cluster' : primaryNs.join(', ')}`}
      onStatus={onPrimaryStatus}
    />
  )

  const linked = linkedDefs.map((def, idx) => {
    const i = idx + 1
    const paneId = `linked:${i}` as PaneId
    if (def.type === 'containers') return <ContainersPane key={paneId} tab={tab} pod={primaryItem} focused={tab.focus === paneId} active={active} />
    return <LinkedPane key={paneId} tab={tab} paneId={paneId} def={def} source={sourceOf(i)} kind={targetKindFor(def.relation, sourceOf(i))} active={active} />
  })

  const top = linked.length ? (
    <Split direction="horizontal" sizes={tab.splitters[layoutKey] ?? [0.58, 0.42]} onCommit={(s) => tabActions.setSplitter(tab.id, layoutKey, s)} className="h-full">
      {primary}
      <Split direction="vertical" sizes={tab.splitters[`${layoutKey}:v`]} onCommit={(s) => tabActions.setSplitter(tab.id, `${layoutKey}:v`, s)} className="h-full">
        {linked}
      </Split>
    </Split>
  ) : (
    primary
  )

  const hasDock = tab.dock.panes.length > 0
  return (
    <div className="flex h-full min-h-0 flex-col">
      {banner}
      <div className="min-h-0 flex-1">
        {!hasDock ? (
          top
        ) : tab.dock.maximized ? (
          <Dock tab={tab} active={active} />
        ) : (
          <Split direction="vertical" sizes={[1 - tab.dock.size, tab.dock.size]} onCommit={(s) => tabActions.setDock(tab.id, { size: s[1] })} className="h-full" min={0.1}>
            {top}
            <Dock tab={tab} active={active} />
          </Split>
        )}
      </div>
    </div>
  )
}

function LinkedPane({ tab, paneId, def, source, kind, active }: { tab: Tab; paneId: PaneId; def: LinkedDef; source: SelRef | undefined; kind: Kind | undefined; active: boolean }) {
  const key = source ? feedKey({ context: tab.context, namespaces: [], selector: { related: { from: source.uid || `${source.namespace}/${source.name}`, kind: kindKey(source.kind), relation: def.relation } } }) : null
  const make = useCallback(
    () =>
      create(WatchRequestSchema, {
        context: tab.context,
        namespaces: [],
        selector: { case: 'related', value: { from: source ? refFromSel(tab.context, source) : undefined, relation: def.relation } },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  )
  const onSelect = useCallback((sel: SelRef | undefined) => tabActions.select(tab.id, paneId, sel), [tab.id, paneId])
  const onActivate = useCallback((s: Summary) => tabActions.drillIn(tab.id, selFromSummary(s)), [tab.id])
  const isEvents = def.relation === 'events'
  return (
    <ResourcePane
      tab={tab}
      paneId={paneId}
      title={def.title}
      subtitle={source ? `${source.kind.kind.toLowerCase()}/${source.name}` : undefined}
      watchKey={key}
      makeRequest={make}
      kind={kind}
      mixedKinds={!kind}
      showNamespace={false}
      focused={tab.focus === paneId}
      active={active}
      selected={tab.selection[paneId]}
      onSelect={onSelect}
      onActivate={onActivate}
      autoSelect={false}
      namespaces={[]}
      emptyText={isEvents ? 'No events' : `No ${def.title.toLowerCase()}`}
      placeholder={source ? undefined : <div className="flex h-full items-center justify-center text-xs text-fg-subtle">Select a resource</div>}
    />
  )
}

function Banner({ tone, icon, children }: { tone: 'warning' | 'error'; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className={`flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs ${tone === 'error' ? 'border-error/25 bg-error/8 text-error' : 'border-warning/25 bg-warning/10 text-fg'}`}>
      <span className={tone === 'error' ? 'text-error' : 'text-warning'}>{icon}</span>
      <span className="min-w-0 truncate">{children}</span>
    </div>
  )
}
