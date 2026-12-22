import { Component, Suspense, type ErrorInfo, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, Maximize2, Minimize2, Pin, TriangleAlert, X } from 'lucide-react'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { cn } from '@/lib/utils'
import { tabActions, type DockPane, type Tab } from '@/store/tabs'
import { Tip } from '@/components/ui/tooltip'
import { confirmDiscard } from '@/features/editor/dirty'
import { ResourceTitle, Spinner, Toolbar } from '@/features/editor/common'
import { dockKindOf } from './dockKinds'
import { isChunkLoadError, reloadOnce } from '@/app/chunkReload'

/** Shown in the dock pane while its lazy chunk loads (the editor's is large on first use). */
function PaneLoading({ pane }: { pane: DockPane }) {
  return (
    <div className="flex h-full min-h-0 flex-col" aria-busy="true">
      {dockKindOf(pane).titleBar && (
        <Toolbar>
          <ResourceTitle target={pane.target} />
        </Toolbar>
      )}
      <div className="min-h-0 flex-1">
        <Spinner label={dockKindOf(pane).loading} />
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
    {
      keys: ['P'],
      description: 'Pin this preview pane (the next y / d / l opens a new one)',
      group: 'Dock',
      handler: () => {
        if (!current?.preview) return false
        tabActions.pinDock(tab.id, current.id)
      },
    },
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
                data-preview={p.preview || undefined}
                onDoubleClick={() => tabActions.pinDock(tab.id, p.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault()
                    close(p.id)
                    return
                  }
                  tabActions.setDock(tab.id, { active: p.id })
                }}
              >
                <span className={cn(isCur ? 'text-accent' : 'text-fg-subtle')}>{dockKindOf(p).icon}</span>
                <span className="text-fg-subtle">{dockKindOf(p).verb}</span>
                <span
                  className={cn('mono max-w-56 truncate', p.preview && 'italic')}
                  title={p.preview ? 'Preview: the next one of its kind replaces it. Shift+P or double-click keeps it open.' : undefined}
                >
                  {dockKindOf(p).title(p)}
                </span>
                {p.preview && (
                  <Tip content="Keep open (Shift+P)">
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label="Keep open"
                      className="rounded p-0.5 text-fg-subtle hover:bg-border hover:text-fg [&_svg]:size-3"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => tabActions.pinDock(tab.id, p.id)}
                    >
                      <Pin />
                    </button>
                  </Tip>
                )}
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
          const C = dockKindOf(p).component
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
