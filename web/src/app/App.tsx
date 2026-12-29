import { useEffect, useState } from 'react'
import { scopeOf } from '@/store/scope'
import { appKeyBindings } from './appCommands'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { installKeyListener, LEVEL, useKeys, useScope } from '@/keys/keys'
import { startBackendMonitor, useCluster } from '@/store/cluster'
import { keepUiState, useRestoreError } from '@/store/savedUi'
import { useActiveTab, useTabs } from '@/store/tabs'
import { resolvedDark, useUi } from '@/store/ui'
import { TabBar, Logo } from '@/features/tabs/TabBar'
import { useTabContexts } from '@/features/tabs/useTabContexts'
import { SettingsDialog } from '@/features/settings/SettingsDialog'
import { StatusBar } from '@/features/statusbar/StatusBar'
import { DiagnosticsPanel } from '@/features/diagnostics/DiagnosticsPanel'
import { TabView } from '@/features/panes/TabView'
import { CommandBar } from '@/features/command-bar/CommandBar'
import { Dialogs } from '@/features/dialogs/Dialogs'
import { ContextPicker, NamespacePicker, SortPicker, UrlPicker } from '@/features/pickers/Pickers'
import { HelpOverlay } from '@/features/help/HelpOverlay'
import { HistoryPanel } from '@/features/history/HistoryPanel'
import { BookmarksDialog } from '@/features/bookmarks/BookmarksDialog'
import { startVisitRecorder } from '@/store/visits'
import { startRunsGc } from '@/store/commands'
import { RunMenu } from '@/features/commands/RunMenu'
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

/** Gives the whole page the accent of the active Tab's Context. */
function useContextAccent() {
  const accent = useTabContexts(useActiveTab())?.accent
  useEffect(() => {
    if (accent) document.documentElement.dataset.accent = accent
    else delete document.documentElement.dataset.accent
  }, [accent])
}

/** Browser tab title: `KETUI - <context>` of the active Tab, so windows on different Contexts are told apart. */
function useDocumentTitle() {
  const context = useTabs((s) => {
    const t = s.tabs.find((x) => x.id === s.activeId)
    return t ? scopeOf(t).label : undefined
  })
  useEffect(() => {
    document.title = context ? `KETUI - ${context}` : 'KETUI'
  }, [context])
}

/** Boot: follows the Backend, and restores what the user left. True once there is something to show. */
function useBoot() {
  const hydrated = useTabs((s) => s.hydrated)
  useEffect(() => {
    installKeyListener()
    const ac = new AbortController()
    startBackendMonitor(ac.signal)
    const stopKeeping = keepUiState()
    return () => {
      ac.abort()
      stopKeeping()
    }
  }, [])

  useEffect(() => {
    if (!hydrated) return
    prefetchHeavyPanes()
    const stopRecorder = startVisitRecorder()
    const stopRunsGc = startRunsGc()
    return () => {
      stopRecorder()
      stopRunsGc()
    }
  }, [hydrated])

  return hydrated
}

/** The global keys: App Commands (`appCommands.ts`), shared with the Command Bar. */
function GlobalKeys() {
  useScope('global', LEVEL.global)
  useKeys('global', appKeyBindings())
  return null
}

function Splash() {
  const backend = useCluster((s) => s.backend)
  const error = useRestoreError((s) => s.error)
  return (
    <div className="flex h-full items-center justify-center">
      <div className="flex flex-col items-center gap-3 text-fg-subtle">
        <Logo className="size-7 animate-pulse-soft" />
        <span className="text-xs">{backend === 'down' ? 'Waiting for the Backend…' : error ? 'Can’t read your saved Tabs, trying again…' : 'Connecting…'}</span>
        {backend !== 'down' && error && <span className="mono max-w-lg px-6 text-center text-2xs">{error}</span>}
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
  useContextAccent()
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
        <DiagnosticsPanel />
        <StatusBar />
      </div>
      <CommandBar />
      <NamespacePicker />
      <ContextPicker />
      <SortPicker />
      <UrlPicker />
      <RunMenu />
      <HelpOverlay />
      <HistoryPanel />
      <BookmarksDialog />
      <SettingsDialog />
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
