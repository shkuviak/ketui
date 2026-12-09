import { useEffect, useState } from 'react'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { installKeyListener, LEVEL, useKeys, useScope } from '@/keys/keys'
import { startBackendMonitor, useCluster } from '@/store/cluster'
import { applyLoadedTheme, loadState, startStateSaver } from '@/store/persist'
import { newTabState, tabActions, tabContextLabel, useTabs } from '@/store/tabs'
import { resolvedDark, ui, useUi } from '@/store/ui'
import { TabBar, Logo } from '@/features/tabs/TabBar'
import { StatusBar } from '@/features/statusbar/StatusBar'
import { TabView } from '@/features/panes/TabView'
import { CommandBar } from '@/features/command-bar/CommandBar'
import { Dialogs } from '@/features/dialogs/Dialogs'
import { ContextPicker, NamespacePicker, SortPicker } from '@/features/pickers/Pickers'
import { HelpOverlay } from '@/features/help/HelpOverlay'
import { HistoryPanel } from '@/features/history/HistoryPanel'
import { startVisitRecorder, visitActions } from '@/store/visits'
import { startRunsGc } from '@/store/commands'
import { RunMenu } from '@/features/commands/RunMenu'
import { closeTabWithConfirm } from '@/features/tabs/tabCommands'
import { toggleProblems } from '@/features/problems/problems'
import { toggleTimeline } from '@/features/timeline/timeline'
import { Kbd } from '@/components/ui/kbd'
import { BackendOverlay } from './BackendOverlay'
import { prefetchHeavyPanes } from '@/features/dock/loaders'

function useThemeClass() {
  const theme = useUi((s) => s.theme)
  const [dark, setDark] = useState(() => resolvedDark(theme))
  useEffect(() => {
    const apply = () => setDark(resolvedDark(theme))
    apply()
    const mq = matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [theme])
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])
  return dark
}

/** Browser tab title: `KETUI - <context>` of the active Tab, so windows on different Contexts are told apart. */
function useDocumentTitle() {
  const context = useTabs((s) => {
    const t = s.tabs.find((x) => x.id === s.activeId)
    return t ? tabContextLabel(t) : undefined
  })
  useEffect(() => {
    document.title = context ? `KETUI - ${context}` : 'KETUI'
  }, [context])
}

/**
 * Boot: start the Backend monitor (Hello + WatchContexts + WatchLayouts),
 * restore Tabs from StateService, or create the first Tab on the
 * kubeconfig's current Context, default namespace, Pods (US-1.2/1.3).
 */
function useBoot() {
  const hydrated = useTabs((s) => s.hydrated)
  const contextsLoaded = useCluster((s) => s.contextsLoaded)
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof loadState>> | undefined>(undefined)

  useEffect(() => {
    installKeyListener()
    const ac = new AbortController()
    startBackendMonitor(ac.signal)
    void loadState().then((s) => {
      applyLoadedTheme(s?.theme)
      setLoaded(s)
    })
    return () => ac.abort()
  }, [])

  useEffect(() => {
    if (hydrated || loaded === undefined) return
    if (loaded?.visits.length) visitActions.hydrate(loaded.visits)
    if (loaded && loaded.tabs.length) {
      tabActions.hydrate(loaded.tabs, loaded.activeId)
      return
    }
    if (!contextsLoaded) return
    const ctxs = useCluster.getState().contexts
    const cur = ctxs.find((c) => c.current) ?? ctxs[0]
    if (cur) tabActions.hydrate([newTabState(cur.name, [cur.defaultNamespace || 'default'])], null)
    else tabActions.hydrate([], null)
  }, [hydrated, loaded, contextsLoaded])

  useEffect(() => {
    if (!hydrated) return
    prefetchHeavyPanes()
    const stopRecorder = startVisitRecorder()
    const stopSaver = startStateSaver()
    const stopRunsGc = startRunsGc()
    return () => {
      stopRecorder()
      stopSaver()
      stopRunsGc()
    }
  }, [hydrated])

  return hydrated
}

function GlobalKeys() {
  useScope('global', LEVEL.global)
  useKeys('global', [
    { keys: ['ctrl+k', 'meta+k'], description: 'Command Bar', group: 'Global', inInput: true, handler: () => ui.open({ type: 'command' }) },
    { keys: [':'], description: 'Command Bar (k9s style)', group: 'Global', handler: () => ui.open({ type: 'command' }) },
    { keys: ['?'], description: 'Keyboard shortcuts', group: 'Global', handler: () => ui.open({ type: 'help' }) },
    { keys: ['H', 'alt+h'], description: 'Page history: search and reopen a page', group: 'Global', handler: () => ui.open({ type: 'history' }) },
    { keys: ['alt+h'], description: 'Page history', group: 'Global', inInput: true, hidden: true, handler: () => ui.open({ type: 'history' }) },
    {
      keys: ['!'],
      description: 'Problems view (again: back)',
      group: 'Global',
      handler: () => {
        const id = useTabs.getState().activeId
        if (id) toggleProblems(id)
      },
    },
    {
      keys: ['T'],
      description: 'Timeline view (again: back)',
      group: 'Global',
      handler: () => {
        const id = useTabs.getState().activeId
        if (id) toggleTimeline(id)
      },
    },
    { keys: ['alt+t'], description: 'New Tab', group: 'Tabs', inInput: true, handler: () => ui.open({ type: 'context', mode: 'new-tab' }) },
    {
      keys: ['alt+w'],
      description: 'Close Tab',
      group: 'Tabs',
      inInput: true,
      handler: () => {
        const id = useTabs.getState().activeId
        if (id) closeTabWithConfirm(id)
      },
    },
    { keys: ['alt+arrowright'], description: 'Next Tab', group: 'Tabs', inInput: true, handler: () => tabActions.cycle(1) },
    { keys: ['alt+arrowleft'], description: 'Previous Tab', group: 'Tabs', inInput: true, handler: () => tabActions.cycle(-1) },
    {
      keys: ['alt+1', 'alt+2', 'alt+3', 'alt+4', 'alt+5', 'alt+6', 'alt+7', 'alt+8', 'alt+9'],
      description: 'Switch to Tab 1…9',
      group: 'Tabs',
      inInput: true,
      handler: (e) => {
        const d = (e.code ?? '').replace('Digit', '') || e.key
        tabActions.activateIndex(Number(d) - 1)
      },
    },
  ])
  return null
}

function Splash() {
  const backend = useCluster((s) => s.backend)
  return (
    <div className="flex h-full items-center justify-center">
      <div className="flex flex-col items-center gap-3 text-fg-subtle">
        <Logo className="size-7 animate-pulse-soft" />
        <span className="text-xs">{backend === 'down' ? 'Waiting for the Backend…' : 'Connecting…'}</span>
      </div>
    </div>
  )
}

function NoTabs() {
  return (
    <div className="flex h-full items-center justify-center">
      <div className="text-center">
        <Logo className="mx-auto size-8 opacity-80" />
        <div className="mt-3 text-sm font-medium">No Tabs open</div>
        <div className="mt-1 flex items-center justify-center gap-1 text-xs text-fg-muted">
          Press <Kbd>Alt T</Kbd> to open a Tab on a Context, or <Kbd>⌘K</Kbd>
        </div>
      </div>
    </div>
  )
}

export default function App() {
  const dark = useThemeClass()
  const hydrated = useBoot()
  useDocumentTitle()
  const tabs = useTabs((s) => s.tabs)
  const activeId = useTabs((s) => s.activeId)

  return (
    <TooltipProvider delayDuration={400} skipDelayDuration={100}>
      <GlobalKeys />
      <div className="flex h-full flex-col">
        <TabBar />
        <main className="relative min-h-0 flex-1">
          {!hydrated ? (
            <Splash />
          ) : tabs.length === 0 ? (
            <NoTabs />
          ) : (
            tabs.map((t) => (
              // Inactive Tabs stay mounted (streams linger) but hidden, so switching is instant.
              <div key={t.id} className={t.id === activeId ? 'absolute inset-0' : 'hidden'}>
                <TabView tab={t} active={t.id === activeId} />
              </div>
            ))
          )}
        </main>
        <StatusBar />
      </div>
      <CommandBar />
      <NamespacePicker />
      <ContextPicker />
      <SortPicker />
      <RunMenu />
      <HelpOverlay />
      <HistoryPanel />
      <Dialogs />
      <BackendOverlay />
      <Toaster
        theme={dark ? 'dark' : 'light'}
        position="bottom-right"
        offset={{ bottom: 36, right: 12 }}
        toastOptions={{
          classNames: {
            toast: '!rounded-lg !border-border !bg-bg-elevated !text-fg !shadow-pop !text-sm !py-2.5 !px-3',
            description: '!text-fg-muted !text-xs mono',
          },
        }}
        visibleToasts={4}
        closeButton
      />
    </TooltipProvider>
  )
}
