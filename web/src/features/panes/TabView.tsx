import { useEffect, useMemo } from 'react'
import { useTabScope } from '@/store/useScope'
import { create } from '@bufbuild/protobuf'
import { toast } from 'sonner'
import { KeyRound, PlugZap, WifiOff } from 'lucide-react'
import { ConnectionState, WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { kindKey } from '@/lib/k8s'
import { feedsKey, useFeedItem, type FeedSpec } from '@/store/feed'
import { primaryFeedSpecs } from './primaryFeeds'
import { useTabContexts } from '@/features/tabs/useTabContexts'
import { knownKinds, loadKinds, loadNamespaces, loadRelations, useCluster } from '@/store/cluster'
import { tabActions, type PaneId, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { Split } from '@/components/Split'
import { Button } from '@/components/ui/button'
import { Dock } from '@/features/dock/Dock'
import { primaryViewOf } from './primaryViews'
import { LayoutView } from '@/features/layout/LayoutView'
import { usePrefetch } from './usePrefetch'
import { EditBar, EditKeys } from '@/features/layout/EditMode'
import { cyclePreset, paneKey, resolveLayout, startEdit } from '@/features/layout/state'
import { leaves, mkPane, validate } from '@/features/layout/tree'

/** A Primary view's Tab before it has a selection (so no Layout yet): the view alone. */
const VIEW_ONLY = mkPane({ id: 'main', view: 'primary' })
const NO_FEEDS: FeedSpec[] = []
const noRequest = () => create(WatchRequestSchema, {})

export function TabView({ tab, active }: { tab: Tab; active: boolean }) {
  const scope = useTabScope(tab)
  // Columns and the Layout come from the home Context's kinds.
  const kinds = useCluster((s) => knownKinds(s, scope.home))
  const layouts = useCluster((s) => s.layouts)
  const contextsLoaded = useCluster((s) => s.contextsLoaded)
  // Members removed from the kubeconfig. A fleet Tab carries on with the others; only a Tab whose
  // every Context is gone has nothing left to show.
  const goneKey = useCluster((s) => (s.contextsLoaded ? scope.contexts.filter((c) => !s.contexts.some((k) => k.name === c)).join('\n') : ''))
  const gone = useMemo(() => (goneKey ? goneKey.split('\n') : []), [goneKey])
  const allGone = gone.length === scope.contexts.length
  useEffect(() => {
    if (!gone.length || allGone) return
    tabActions.setContexts(tab.id, scope.contexts.filter((c) => !gone.includes(c)), tab.namespaces)
    toast.warning(`Removed ${gone.join(', ')} from this fleet`, { description: 'No longer in your kubeconfig.' })
  }, [gone, allGone, scope, tab.id, tab.namespaces])
  const info = useTabContexts(tab)

  // Every member of a fleet: rows' actions follow their own Context's kinds.
  useEffect(() => {
    for (const c of scope.contexts) {
      void loadKinds(c)
      void loadNamespaces(c, true) // ready before the picker opens
    }
  }, [scope])
  usePrefetch(tab.id, scope, tab.namespaces, active)

  // A Primary view (Problems, Timeline, Port-forwards) replaces the Primary Pane's table (primaryViews.tsx).
  const view = primaryViewOf(tab.primary.kind)

  // ---------- Primary Pane feeds (shared with the Primary Pane's table) ----------
  const specs = view ? NO_FEEDS : primaryFeedSpecs(tab, tab.primary.kind)
  const specsKey = feedsKey(specs)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const primaryFeeds = useMemo(() => specs, [specsKey])
  const primarySel = tab.selection.primary
  // The selected row's item comes from its own Context's feed.
  const selSpec = primaryFeeds.find((s) => s.context === primarySel?.context)
  const feedItem = useFeedItem(selSpec?.key ?? null, selSpec?.make ?? noRequest, primarySel)
  const primaryItem = view ? view.item?.(primarySel) : feedItem

  // ---------- Layout in effect ----------
  const layoutKind = view ? (view.layout === 'selection' ? primarySel?.kind : undefined) : tab.primary.kind
  const eff = useMemo(() => (layoutKind ? resolveLayout(layouts, tab, layoutKind) : undefined), [layouts, tab, layoutKind])
  const editing = !!tab.edit && !!eff && tab.edit.kindKey === eff.kindKey
  const root = editing ? tab.edit!.root : (eff?.root ?? VIEW_ONLY)
  const issues = useMemo(() => (editing ? validate(root) : []), [editing, root])

  // Leaving the kind (drill-in, Problems selection moving to another kind) ends edit mode.
  useEffect(() => {
    if (tab.edit && (!eff || tab.edit.kindKey !== eff.kindKey)) tabActions.setEdit(tab.id, null)
  }, [tab.edit, eff, tab.id])

  // Relations of every selected resource's kind: Linked Pane columns, the fit of each view.
  const selKinds = Object.values(tab.selection)
    .map((s) => (s ? kindKey(s.kind) : ''))
    .filter(Boolean)
    .sort()
    .join(',')
  useEffect(() => {
    if (layoutKind) void loadRelations(layoutKind)
    for (const s of Object.values(tab.selection)) if (s) void loadRelations(s.kind)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKind?.group, layoutKind?.kind, selKinds])

  // ---------- keys (Tab scope) ----------
  const hasDock = tab.dock.panes.length > 0
  const order: PaneId[] = [...leaves(root).map(paneKey), ...(hasDock && !tab.dock.minimized ? (['dock'] as PaneId[]) : [])]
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
    { keys: ['ctrl+l'], description: 'Edit the Layout', group: 'Layout', handler: () => startEdit(tab.id) },
    { keys: ['alt+l'], description: 'Next Layout preset', group: 'Layout', handler: () => cyclePreset(tab.id, 1) },
    { keys: ['alt+shift+l'], description: 'Previous Layout preset', group: 'Layout', hidden: true, handler: () => cyclePreset(tab.id, -1) },
    hasDock && { keys: ['z'], description: 'Minimise / restore the dock (panes stay open)', group: 'Dock', handler: () => tabActions.toggleDockMinimized(tab.id) },
    hasDock && { keys: ['Z'], description: 'Maximise / restore the dock', group: 'Dock', handler: () => tabActions.toggleDockMaximized(tab.id) },
  ])

  // A Pane that vanished from the Layout (preset switch, revert) gives focus back to the Primary Pane.
  useEffect(() => {
    if (tab.focus !== 'dock' && !order.includes(tab.focus)) tabActions.focus(tab.id, 'primary')
  })

  // ---------- context-level problems ----------
  if (contextsLoaded && allGone) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="max-w-sm text-center">
          <div className="mx-auto mb-3 flex size-9 items-center justify-center rounded-full bg-error/10 text-error">
            <PlugZap className="size-4" />
          </div>
          <div className="text-sm font-semibold">{scope.fleet ? `None of ${scope.contexts.join(', ')} exist any more` : `Context “${scope.home}” no longer exists`}</div>
          <div className="mt-1 text-xs text-fg-muted">It was removed from your kubeconfig. Pick another Context for this Tab.</div>
          <Button className="mt-4" variant="accent" onClick={() => ui.open({ type: 'context', mode: 'switch' })}>
            Choose another Context
          </Button>
        </div>
      </div>
    )
  }

  // In a fleet Tab, the members in the worst state (the others keep showing their rows).
  const troubled = info?.troubled ?? []
  const names = <b className="font-semibold">{troubled.map((c) => c.name).join(', ')}</b>
  const why = troubled.length === 1 && troubled[0].error ? troubled[0].error : ''
  const banner =
    info?.state === ConnectionState.AUTH_ERROR ? (
      <Banner tone="error" icon={<KeyRound className="size-3.5" />}>
        Credentials for {names} expired or are invalid{why ? `: ${why}` : ''}. Re-run your login; KETUI reconnects by itself.
      </Banner>
    ) : info?.state === ConnectionState.DEGRADED ? (
      <Banner tone="warning" icon={<WifiOff className="size-3.5" />}>
        {troubled.length > 1 ? 'Clusters' : 'Cluster'} {names} {troubled.length > 1 ? 'are' : 'is'} unreachable{why ? ` (${why})` : ''}. Showing the last known data; reconnecting…
      </Banner>
    ) : null

  const top =
    view?.layout === 'none' ? (
      view.render({ tab, focused: tab.focus === 'primary', active })
    ) : (
    <LayoutView
      tab={tab}
      active={active}
      root={root}
      eff={eff}
      kinds={kinds}
      layoutKind={layoutKind}
      primaryView={view}
      editing={editing}
      issues={issues}
      primaryItem={primaryItem}
      primaryFeeds={primaryFeeds}
    />
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      {banner}
      <div className="min-h-0 flex-1">
        {!hasDock ? (
          top
        ) : (
          // One tree for split, minimised and maximised: the Dock (and its shells, streams) never remounts.
          <Split
            direction="vertical"
            sizes={[1 - tab.dock.size, tab.dock.size]}
            onCommit={(s) => tabActions.setDock(tab.id, { size: s[1] })}
            flex={tab.dock.minimized ? ['1 1 0px', '0 0 2rem'] : tab.dock.maximized ? ['0 0 0px', '1 1 0px'] : undefined}
            className="h-full"
            min={0.1}
          >
            {top}
            <Dock tab={tab} active={active} />
          </Split>
        )}
      </div>
      {editing && <EditBar tab={tab} eff={eff} issues={issues} />}
      {editing && <EditKeys tab={tab} active={active} eff={eff} />}
    </div>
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
