import { useCallback, useEffect, useMemo } from 'react'
import { create } from '@bufbuild/protobuf'
import { KeyRound, PlugZap, WifiOff } from 'lucide-react'
import { ConnectionState, WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { kindKey, toKindRef } from '@/lib/k8s'
import { feedKey, useFeedItem } from '@/store/feed'
import { loadKinds, loadRelations, useCluster } from '@/store/cluster'
import { tabActions, type PaneId, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { Split } from '@/components/Split'
import { Button } from '@/components/ui/button'
import { Dock } from '@/features/dock/Dock'
import { isProblems } from '@/features/problems/problems'
import { isPortForwards } from '@/features/portforward/portforward'
import { PortForwardsPane } from '@/features/portforward/PortForwardsPane'
import { useProblems } from '@/features/problems/store'
import { LayoutView } from '@/features/layout/LayoutView'
import { EditBar, EditKeys } from '@/features/layout/EditMode'
import { cyclePreset, paneKey, resolveLayout, startEdit } from '@/features/layout/state'
import { leaves, mkPane, validate } from '@/features/layout/tree'

const PROBLEMS_ONLY = mkPane({ id: 'main', view: 'primary' })

export function TabView({ tab, active }: { tab: Tab; active: boolean }) {
  const kinds = useCluster((s) => s.kinds[tab.context])
  const layouts = useCluster((s) => s.layouts)
  const ctx = useCluster((s) => s.contexts.find((c) => c.name === tab.context))
  const contextsLoaded = useCluster((s) => s.contextsLoaded)

  useEffect(() => {
    void loadKinds(tab.context)
  }, [tab.context])

  // The Problems view replaces the Primary Pane; its selection drives the other Panes (features/problems).
  const problemsMode = isProblems(tab.primary.kind)
  // The port-forward list replaces the whole Layout (features/portforward).
  const pfMode = isPortForwards(tab.primary.kind)

  // ---------- Primary Pane feed (shared with the Primary Pane's table) ----------
  const primaryNs = tab.overrides.primary?.namespaces ?? tab.namespaces
  const primaryKey = problemsMode || pfMode ? null : feedKey({ context: tab.context, namespaces: primaryNs, selector: { kind: kindKey(tab.primary.kind) } })
  const makePrimary = useCallback(
    () => create(WatchRequestSchema, { context: tab.context, namespaces: primaryNs, selector: { case: 'kind', value: { kind: toKindRef(tab.primary.kind) } } }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [primaryKey],
  )
  const primarySel = tab.selection.primary
  const feedItem = useFeedItem(primaryKey, makePrimary, primarySel?.uid)
  const problems = useProblems(problemsMode ? tab.context : null, tab.namespaces)
  const primaryItem = problemsMode ? problems.problems.find((p) => p.summary?.ref?.uid === primarySel?.uid)?.summary : feedItem

  // ---------- Layout in effect ----------
  const layoutKind = pfMode ? undefined : problemsMode ? primarySel?.kind : tab.primary.kind
  const eff = useMemo(() => (layoutKind ? resolveLayout(layouts, tab, layoutKind) : undefined), [layouts, tab, layoutKind])
  const editing = !!tab.edit && !!eff && tab.edit.kindKey === eff.kindKey
  const root = editing ? tab.edit!.root : (eff?.root ?? PROBLEMS_ONLY)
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
  const order: PaneId[] = [...leaves(root).map(paneKey), ...(tab.dock.panes.length ? (['dock'] as PaneId[]) : [])]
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
  ])

  // A Pane that vanished from the Layout (preset switch, revert) gives focus back to the Primary Pane.
  useEffect(() => {
    if (tab.focus !== 'dock' && !order.includes(tab.focus)) tabActions.focus(tab.id, 'primary')
  })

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

  const top = pfMode ? (
    <PortForwardsPane tab={tab} focused={tab.focus === 'primary'} active={active} />
  ) : (
    <LayoutView
      tab={tab}
      active={active}
      root={root}
      eff={eff}
      kinds={kinds}
      layoutKind={layoutKind}
      problemsMode={problemsMode}
      editing={editing}
      issues={issues}
      primaryItem={primaryItem}
      primaryWatchKey={primaryKey}
      makePrimary={makePrimary}
    />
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
