import { lazy, type ComponentType, type ReactNode } from 'react'
import { FileCode2, FileText, Network, PencilLine, Play, ScrollText, SquareTerminal } from 'lucide-react'
import type { DockKind, DockPane, DockPaneOf } from '@/store/tabs'
import type { DockPaneProps } from './types'
import { dockLoaders } from './loaders'

/** Everything the dock knows about one kind of pane. Options and minimum size: `store/tabs.ts`. */
export interface DockKindDef<K extends DockKind> {
  icon: ReactNode
  /** Shown before the title in the dock's tab strip. */
  verb: string
  /** Shown while the pane's lazy chunk loads. */
  loading: string
  /** While loading, show the resource's title bar (panes with their own header don't). */
  titleBar: boolean
  /** The tab strip title. */
  title: (p: DockPaneOf<K>) => string
  component: ComponentType<DockPaneProps<K>>
}

const TerminalPane = lazy(dockLoaders.exec)

const logsSuffix = (o: DockPaneOf<'logs'>['opts']) => (o.container ? ` · ${o.container === '*' ? 'all' : o.container}` : o.pod ? ` · ${o.pod}` : '')

export const DOCK_KINDS: { [K in DockKind]: DockKindDef<K> } = {
  logs: {
    icon: <ScrollText />,
    verb: 'logs',
    loading: 'Opening logs…',
    titleBar: false,
    title: (p) => `${p.target.name}${p.opts.refs?.length ? ` +${p.opts.refs.length}` : ''}${logsSuffix(p.opts)}`,
    component: lazy(dockLoaders.logs),
  },
  exec: { icon: <SquareTerminal />, verb: 'shell', loading: 'Opening shell…', titleBar: false, title: (p) => p.target.name, component: TerminalPane },
  debug: { icon: <SquareTerminal />, verb: 'debug', loading: 'Opening shell…', titleBar: false, title: (p) => p.opts.debug.of, component: TerminalPane },
  graph: { icon: <Network />, verb: 'graph', loading: 'Loading graph…', titleBar: true, title: (p) => p.target.name, component: lazy(dockLoaders.graph) },
  yaml: { icon: <FileCode2 />, verb: 'yaml', loading: 'Loading editor…', titleBar: true, title: (p) => p.target.name, component: lazy(dockLoaders.yaml) },
  describe: { icon: <FileText />, verb: 'describe', loading: 'Loading…', titleBar: true, title: (p) => p.target.name, component: lazy(dockLoaders.describe) },
  edit: { icon: <PencilLine />, verb: 'edit', loading: 'Loading editor…', titleBar: true, title: (p) => p.target.name, component: lazy(dockLoaders.edit) },
  command: {
    icon: <Play />,
    verb: 'run',
    loading: 'Starting…',
    titleBar: false,
    title: (p) => {
      const n = p.opts.runs.length || 1
      return `${p.opts.label ? `${p.opts.label} · ` : ''}${p.target.name}${n > 1 ? ` +${n - 1}` : ''}`
    },
    component: lazy(dockLoaders.command),
  },
}

/** The definition of a pane's kind, typed for that pane (TypeScript can't correlate the two). */
export function dockKindOf(p: DockPane): DockKindDef<DockKind> {
  return DOCK_KINDS[p.type] as unknown as DockKindDef<DockKind>
}
