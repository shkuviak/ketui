import { Component, lazy, Suspense, type ErrorInfo, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, FileCode2, FileText, Maximize2, Minimize2, Network, PencilLine, Play, ScrollText, SquareTerminal, TriangleAlert, X } from 'lucide-react'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { cn } from '@/lib/utils'
import { tabActions, type DockKind, type DockPane, type Tab } from '@/store/tabs'
import { Tip } from '@/components/ui/tooltip'
import type { DockPaneProps } from './types'
import { confirmDiscard } from '@/features/editor/dirty'
import { ResourceTitle, Spinner, Toolbar } from '@/features/editor/common'
import { dockLoaders } from './loaders'
import { isChunkLoadError, reloadOnce } from '@/app/chunkReload'

const LogsPane = lazy(dockLoaders.logs)
const TerminalPane = lazy(dockLoaders.exec)
const GraphPane = lazy(dockLoaders.graph)
const YamlPane = lazy(dockLoaders.yaml)
const DescribePane = lazy(dockLoaders.describe)
const EditPane = lazy(dockLoaders.edit)
const CommandPane = lazy(dockLoaders.command)

const components: Record<DockKind, React.ComponentType<DockPaneProps>> = {
  logs: LogsPane,
  exec: TerminalPane,
  graph: GraphPane,
  yaml: YamlPane,
  describe: DescribePane,
  edit: EditPane,
  command: CommandPane,
}

const icons: Record<DockKind, React.ReactNode> = {
  logs: <ScrollText />,
  exec: <SquareTerminal />,
  graph: <Network />,
  yaml: <FileCode2 />,
  describe: <FileText />,
  edit: <PencilLine />,
  command: <Play />,
}

const verbs: Record<DockKind, string> = { logs: 'logs', exec: 'shell', graph: 'graph', yaml: 'yaml', describe: 'describe', edit: 'edit', command: 'run' }

const loadingLabel: Record<DockKind, string> = {
  logs: 'Opening logs…',
  exec: 'Opening shell…',
  graph: 'Loading graph…',
  yaml: 'Loading editor…',
  describe: 'Loading…',
  edit: 'Loading editor…',
  command: 'Starting…',
}

/** Shown in the dock pane while its lazy chunk loads (the editor's is large on first use). */
function PaneLoading({ pane }: { pane: DockPane }) {
  return (
    <div className="flex h-full min-h-0 flex-col" aria-busy="true">
      {pane.type !== 'logs' && pane.type !== 'exec' && pane.type !== 'command' && (
        <Toolbar>
          <ResourceTitle target={pane.target} />
        </Toolbar>
      )}
      <div className="min-h-0 flex-1">
        <Spinner label={loadingLabel[pane.type]} />
      </div>
    </div>
  )
}

/**
 * Keeps a dock pane that fails to load (stale chunk after an upgrade) or crashes from taking the
 * whole app down. A chunk-load failure also triggers one automatic reload.
 */
export class PaneBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('dock pane failed', error, info.componentStack)
    if (isChunkLoadError(error)) reloadOnce()
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <TriangleAlert className="size-4 text-error" />
        <div className="max-w-lg text-sm text-fg-muted">Failed to load this pane.</div>
        <button type="button" className="text-xs text-accent hover:underline" onClick={() => location.reload()}>
          Reload
        </button>
      </div>
    )
  }
}

function dockTitle(p: DockPane) {
  if (p.opts.debug) return p.opts.debug.of
  if (p.type === 'command') {
    const n = p.opts.runs?.length ?? 1
    return `${p.opts.label ? `${p.opts.label} · ` : ''}${p.target.name}${n > 1 ? ` +${n - 1}` : ''}`
  }
  const extra = p.type === 'logs' && p.opts.container ? ` · ${p.opts.container === '*' ? 'all' : p.opts.container}` : p.type === 'logs' && p.opts.pod ? ` · ${p.opts.pod}` : ''
  const more = p.type === 'logs' && p.opts.refs?.length ? ` +${p.opts.refs.length}` : ''
  return `${p.target.name}${more}${extra}`
}

/** Bottom dock holding tool panes (logs, shell, graph, yaml, describe, edit) as mini-tabs. */
export function Dock({ tab, active }: { tab: Tab; active: boolean }) {
  const minimized = tab.dock.minimized
  const focused = tab.focus === 'dock' && active && !minimized
  const scope = `dock:${tab.id}`
  const panes = tab.dock.panes
  const current = panes.find((p) => p.id === tab.dock.active) ?? panes[0]

  const close = (id: string) => {
    if (confirmDiscard(id)) tabActions.closeDock(tab.id, id)
  }
  const cycle = (d: number) => {
    if (!current || panes.length < 2) return
    const i = panes.indexOf(current)
    tabActions.setDock(tab.id, { active: panes[(i + d + panes.length) % panes.length].id })
  }

  useScope(scope, LEVEL.pane, focused)
  useKeys(scope, [
    { keys: ['q'], description: 'Close this dock pane', group: 'Dock', handler: () => current && close(current.id) },
    { keys: [']'], description: 'Next dock pane', group: 'Dock', handler: () => cycle(1) },
    { keys: ['['], description: 'Previous dock pane', group: 'Dock', handler: () => cycle(-1) },
    { keys: ['escape'], description: 'Back to the Primary Pane', group: 'Dock', handler: () => tabActions.focus(tab.id, 'primary') },
  ])

  return (
    <div
      className={cn('pane-frame flex h-full min-h-0 flex-col bg-bg', focused && 'pane-focused')}
      data-testid="dock"
      data-minimized={minimized || undefined}
      onMouseDown={() => (minimized ? tabActions.toggleDockMinimized(tab.id, false) : tabActions.focus(tab.id, 'dock'))}
    >
      <div className={cn('flex h-8 shrink-0 items-center gap-1 px-1.5', minimized ? 'border-t border-border' : 'border-b border-border', focused ? 'bg-pane-focus-header' : 'bg-bg-subtle', minimized && 'cursor-pointer')}>
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {panes.map((p) => {
            const isCur = p.id === current?.id
            return (
              <div
                key={p.id}
                className={cn(
                  'group flex h-6 shrink-0 cursor-default items-center gap-1.5 rounded-md pr-1 pl-2 text-xs [&_svg]:size-3.5',
                  isCur ? 'bg-bg-muted text-fg' : 'text-fg-muted hover:bg-bg-muted/60 hover:text-fg',
                  isCur && focused && 'ring-1 ring-accent/40',
                )}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault()
                    close(p.id)
                    return
                  }
                  tabActions.setDock(tab.id, { active: p.id })
                }}
              >
                <span className={cn(isCur ? 'text-accent' : 'text-fg-subtle')}>{icons[p.type]}</span>
                <span className="text-fg-subtle">{p.opts.debug ? 'debug' : verbs[p.type]}</span>
                <span className="mono max-w-56 truncate">{dockTitle(p)}</span>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label="Close"
                  className="rounded p-0.5 text-fg-subtle opacity-0 group-hover:opacity-100 hover:bg-border hover:text-fg [&_svg]:size-3"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => close(p.id)}
                >
                  <X />
                </button>
              </div>
            )
          })}
        </div>
        <Tip content={minimized ? 'Restore the dock (z)' : 'Minimise (z)'}>
          <button
            type="button"
            aria-label={minimized ? 'Restore the dock' : 'Minimise the dock'}
            className="rounded p-1 text-fg-subtle hover:bg-bg-muted hover:text-fg [&_svg]:size-3.5"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => tabActions.toggleDockMinimized(tab.id)}
          >
            {minimized ? <ChevronUp /> : <ChevronDown />}
          </button>
        </Tip>
        <Tip content={tab.dock.maximized ? 'Restore (Z)' : 'Maximise (Z)'}>
          <button type="button" className="rounded p-1 text-fg-subtle hover:bg-bg-muted hover:text-fg [&_svg]:size-3.5" onMouseDown={(e) => e.stopPropagation()} onClick={() => tabActions.toggleDockMaximized(tab.id)}>
            {tab.dock.maximized ? <Minimize2 /> : <Maximize2 />}
          </button>
        </Tip>
        <Tip content="Close (q)">
          <button type="button" onMouseDown={(e) => e.stopPropagation()} className="rounded p-1 text-fg-subtle hover:bg-bg-muted hover:text-fg [&_svg]:size-3.5" onClick={() => current && close(current.id)}>
            <X />
          </button>
        </Tip>
      </div>
      {/* Minimised: the panes stay mounted (hidden) so shells and streams keep running. */}
      <div className={cn('relative min-h-0 flex-1', minimized && 'hidden')}>
        {panes.map((p) => {
          const C = components[p.type]
          const visible = p.id === current?.id
          return (
            <div key={p.id} className={cn('absolute inset-0', !visible && 'hidden')}>
              <PaneBoundary>
                <Suspense fallback={<PaneLoading pane={p} />}>
                  <C tab={tab} pane={p} focused={focused && visible} visible={visible && active && !minimized} onClose={() => close(p.id)} />
                </Suspense>
              </PaneBoundary>
            </div>
          )
        })}
      </div>
    </div>
  )
}
