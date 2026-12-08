import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type NodeMouseHandler,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './graph.css'
import { Loader2, Maximize, Minus, Plus, TriangleAlert, Waypoints } from 'lucide-react'
import type { Graph } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { backoffDelay, errorMessage, isAbort, sleep } from '@/api/errors'
import { refFromSel, selFromSummary, selectInTab } from '@/features/actions/navigate'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { useDark } from '@/features/editor/hooks'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { tabActions } from '@/store/tabs'
import { HealthDot } from '@/components/HealthDot'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { healthName, kindLabel } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { K8sNode, type K8sFlowNode } from './K8sNode'
import { layoutGraph, layoutKey, NODE_H, NODE_W } from './layout'
import { nearestInDirection, type Dir } from './nav'

const nodeTypes = { k8s: K8sNode }
const MAX_NODES = 300

type StreamStatus = 'connecting' | 'live' | 'reconnecting'

/** Graph Pane (`g`, US-10.1–10.4). */
export default function GraphPane(props: DockPaneProps) {
  return (
    <ReactFlowProvider>
      <GraphInner {...props} />
    </ReactFlowProvider>
  )
}

function useGraphStream(context: string, props: DockPaneProps) {
  const { target } = props.pane
  const namespaces = props.tab.namespaces
  const nsKey = namespaces.join(',')
  const [graph, setGraph] = useState<Graph | null>(null)
  const [status, setStatus] = useState<StreamStatus>('connecting')
  const [error, setError] = useState('')

  useEffect(() => {
    const ac = new AbortController()
    const signal = ac.signal
    setGraph(null)
    setStatus('connecting')
    setError('')
    void (async () => {
      let attempt = 0
      while (!signal.aborted) {
        try {
          const stream = api().resources.watchGraph(
            { root: refFromSel(context, target), depth: 2, namespaces: nsKey ? nsKey.split(',') : [] },
            { signal },
          )
          for await (const g of stream) {
            setGraph(g)
            setStatus('live')
            setError('')
            attempt = 0
          }
          if (signal.aborted) return
        } catch (e) {
          if (signal.aborted || isAbort(e)) return
          setError(errorMessage(e))
        }
        setStatus('reconnecting')
        await sleep(backoffDelay(attempt++), signal)
      }
    })()
    return () => ac.abort()
  }, [context, target, nsKey])

  return { graph, status, error }
}

function GraphInner(props: DockPaneProps) {
  const { tab, pane, focused, visible } = props
  const rf = useReactFlow()
  const dark = useDark()
  const container = useRef<HTMLDivElement>(null)
  const { graph, status, error } = useGraphStream(tab.context, props)

  // ---- layout (only when the node/edge set changes) ----
  const layoutInput = useMemo(() => {
    if (!graph) return null
    return {
      nodes: graph.nodes.map((n) => n.summary?.ref?.uid ?? '').filter(Boolean),
      edges: graph.edges.map((e) => ({ id: `${e.fromUid}>${e.toUid}:${e.relation}`, from: e.fromUid, to: e.toUid })),
    }
  }, [graph])
  const key = layoutInput ? layoutKey(layoutInput) : ''
  const [positions, setPositions] = useState<{ key: string; pos: Map<string, { x: number; y: number }> }>({ key: '', pos: new Map() })
  const fittedRoot = useRef('')
  const inputRef = useRef(layoutInput)
  inputRef.current = layoutInput

  useEffect(() => {
    const input = inputRef.current
    if (!key || !input) return
    let alive = true
    layoutGraph(input).then(
      (pos) => alive && setPositions({ key, pos }),
      () => {},
    )
    return () => {
      alive = false
    }
  }, [key])

  // ---- cursor ----
  const rootUid = graph?.rootUid ?? ''
  const [cursor, setCursor] = useState('')
  const [hoverEdge, setHoverEdge] = useState('')
  const byUid = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.summary?.ref?.uid ?? '', n])), [graph])
  const cursorUid = cursor && byUid.has(cursor) ? cursor : rootUid

  // Fit when a new root has been laid out.
  useEffect(() => {
    if (!rootUid || !positions.pos.has(rootUid) || fittedRoot.current === rootUid) return
    fittedRoot.current = rootUid
    setCursor(rootUid)
    requestAnimationFrame(() => void rf.fitView({ padding: 0.15, maxZoom: 1.2, duration: 200 }))
  }, [rootUid, positions, rf])

  const nodes: K8sFlowNode[] = useMemo(() => {
    if (!graph) return []
    const out: K8sFlowNode[] = []
    for (const n of graph.nodes) {
      const uid = n.summary?.ref?.uid ?? ''
      const p = positions.pos.get(uid)
      if (!p || !n.summary) continue
      out.push({
        id: uid,
        type: 'k8s',
        position: p,
        width: NODE_W,
        height: NODE_H,
        data: { summary: n.summary, outOfScope: n.outOfScope, isRoot: uid === graph.rootUid, isCursor: uid === cursorUid },
        draggable: false,
        connectable: false,
      })
    }
    return out
  }, [graph, positions, cursorUid])

  const edges: Edge[] = useMemo(() => {
    if (!graph) return []
    const seen = new Set<string>()
    const out: Edge[] = []
    for (const e of graph.edges) {
      const id = `${e.fromUid}>${e.toUid}:${e.relation}`
      if (seen.has(id) || !positions.pos.has(e.fromUid) || !positions.pos.has(e.toUid)) continue
      seen.add(id)
      const hot = e.fromUid === cursorUid || e.toUid === cursorUid || id === hoverEdge
      const color = hot ? 'var(--accent)' : 'var(--border-strong)'
      out.push({
        id,
        source: e.fromUid,
        target: e.toUid,
        type: 'smoothstep',
        label: hot ? e.relation : undefined,
        labelBgPadding: [4, 2],
        labelBgBorderRadius: 3,
        style: { stroke: color, strokeWidth: hot ? 1.5 : 1 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
        zIndex: hot ? 1 : 0,
      })
    }
    return out
  }, [graph, positions, cursorUid, hoverEdge])

  // ---- actions ----
  const selectNode = useCallback(
    (uid: string) => {
      const n = byUid.get(uid)
      if (n?.summary) selectInTab(tab.id, selFromSummary(n.summary))
    },
    [byUid, tab.id],
  )
  const recentre = useCallback(
    (uid: string) => {
      const n = byUid.get(uid)
      if (!n?.summary || uid === rootUid) return
      tabActions.updateDock(tab.id, pane.id, {}, selFromSummary(n.summary))
    },
    [byUid, rootUid, tab.id, pane.id],
  )

  const ensureVisible = (uid: string) => {
    const p = positions.pos.get(uid)
    const el = container.current
    if (!p || !el) return
    const rect = el.getBoundingClientRect()
    const tl = rf.flowToScreenPosition({ x: p.x, y: p.y })
    const br = rf.flowToScreenPosition({ x: p.x + NODE_W, y: p.y + NODE_H })
    if (tl.x < rect.left || tl.y < rect.top || br.x > rect.right || br.y > rect.bottom) {
      void rf.setCenter(p.x + NODE_W / 2, p.y + NODE_H / 2, { zoom: rf.getZoom(), duration: 180 })
    }
  }

  const move = (dir: Dir) => {
    const boxes = [...positions.pos].map(([id, p]) => ({ id, x: p.x, y: p.y, w: NODE_W, h: NODE_H }))
    const next = nearestInDirection(boxes, cursorUid, dir)
    if (next) {
      setCursor(next)
      ensureVisible(next)
    }
  }

  const onNodeClick: NodeMouseHandler<K8sFlowNode> = (_e, n) => {
    setCursor(n.id)
    selectNode(n.id)
  }
  const onNodeDoubleClick: NodeMouseHandler<K8sFlowNode> = (_e, n) => recentre(n.id)

  const scope = dockScope(pane)
  useScope(scope, LEVEL.panel, focused && visible)
  useKeys(scope, [
    { keys: ['arrowleft', 'h'], description: 'Move to the node on the left', group: 'Graph', handler: () => move('left') },
    { keys: ['arrowright', 'l'], description: 'Move to the node on the right', group: 'Graph', handler: () => move('right') },
    { keys: ['arrowup', 'k'], description: 'Move to the node above', group: 'Graph', handler: () => move('up') },
    { keys: ['arrowdown', 'j'], description: 'Move to the node below', group: 'Graph', handler: () => move('down') },
    { keys: ['enter'], description: 'Select node in the Tab (Linked Panes follow)', group: 'Graph', handler: () => selectNode(cursorUid) },
    { keys: ['shift+enter'], description: 'Re-centre the graph on the node', group: 'Graph', handler: () => recentre(cursorUid) },
    { keys: ['0'], description: 'Fit graph to view', group: 'Graph', handler: () => void rf.fitView({ padding: 0.15, maxZoom: 1.2, duration: 200 }) },
    { keys: ['+', '='], description: 'Zoom in', group: 'Graph', handler: () => void rf.zoomIn({ duration: 120 }) },
    { keys: ['-'], description: 'Zoom out', group: 'Graph', handler: () => void rf.zoomOut({ duration: 120 }) },
  ])

  const count = graph?.nodes.length ?? 0
  const rootSummary = byUid.get(rootUid)?.summary

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-bg-subtle px-2.5 text-sm">
        <Waypoints className="size-3.5 text-fg-subtle" />
        <span className="text-2xs font-medium uppercase tracking-wide text-fg-subtle">{kindLabel(pane.target.kind, false)}</span>
        <span className="mono truncate">{pane.target.name}</span>
        {rootSummary && <HealthDot health={healthName(rootSummary.health)} />}
        <span className="text-xs text-fg-subtle">
          {count} node{count === 1 ? '' : 's'}
          {count >= MAX_NODES && <span className="ml-1 text-warning">· capped at {MAX_NODES}</span>}
        </span>
        {status === 'reconnecting' && (
          <span className="inline-flex items-center gap-1 text-xs text-warning">
            <Loader2 className="size-3 animate-spin" /> reconnecting…
          </span>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <Tip content="Zoom out (-)">
            <Button size="icon" variant="ghost" aria-label="Zoom out" onClick={() => void rf.zoomOut({ duration: 120 })}>
              <Minus />
            </Button>
          </Tip>
          <Tip content="Zoom in (+)">
            <Button size="icon" variant="ghost" aria-label="Zoom in" onClick={() => void rf.zoomIn({ duration: 120 })}>
              <Plus />
            </Button>
          </Tip>
          <Tip content="Fit to view (0)">
            <Button size="icon" variant="ghost" aria-label="Fit to view" onClick={() => void rf.fitView({ padding: 0.15, maxZoom: 1.2, duration: 200 })}>
              <Maximize />
            </Button>
          </Tip>
        </div>
      </div>
      <div ref={container} className={cn('relative min-h-0 flex-1', status === 'reconnecting' && 'opacity-70')}>
        {!graph ? (
          <div className="flex h-full items-center justify-center gap-2 text-sm text-fg-subtle">
            {error ? (
              <>
                <TriangleAlert className="size-3.5 text-error" /> {error}
              </>
            ) : (
              <>
                <Loader2 className="size-3.5 animate-spin" /> Building graph…
              </>
            )}
          </div>
        ) : (
          <ReactFlow
            className="ketui-flow"
            colorMode={dark ? 'dark' : 'light'}
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            onNodeClick={onNodeClick}
            onNodeDoubleClick={onNodeDoubleClick}
            onEdgeMouseEnter={(_e, ed) => setHoverEdge(ed.id)}
            onEdgeMouseLeave={() => setHoverEdge('')}
            zoomOnDoubleClick={false}
            minZoom={0.15}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
          </ReactFlow>
        )}
        <Legend />
      </div>
    </div>
  )
}

function Legend() {
  return (
    <div className="pointer-events-none absolute bottom-2 left-2 flex items-center gap-2.5 rounded-md border border-border bg-bg-elevated/90 px-2 py-1 text-2xs text-fg-subtle backdrop-blur">
      {(['ok', 'progressing', 'warning', 'error'] as const).map((h) => (
        <span key={h} className="inline-flex items-center gap-1">
          <HealthDot health={h} /> {h}
        </span>
      ))}
      <span className="inline-flex items-center gap-1">
        <span className="inline-block h-2.5 w-3.5 rounded-[3px] border border-dashed border-fg-subtle opacity-70" /> out of scope
      </span>
      <span className="hidden sm:inline">· ←↑↓→ move · ↵ select · ⇧↵ re-centre · 0 fit</span>
    </div>
  )
}
