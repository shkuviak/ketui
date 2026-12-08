import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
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
import { ElkEdge, type ElkFlowEdge } from './ElkEdge'
import { K8sNode, type K8sFlowNode } from './K8sNode'
import { layoutGraph, layoutKey, nodeWidth, NODE_H, type Layout } from './layout'
import { nearestInDirection, type Dir } from './nav'

const nodeTypes = { k8s: K8sNode }
const edgeTypes = { elk: ElkEdge }
const MAX_NODES = 300
/** Fit never zooms in past 100% nor out below the point where names stop being legible. */
const FIT_MAX_ZOOM = 1
const FIT_MIN_ZOOM = 0.65
const FIT_PAD = { top: 36, right: 48, bottom: 56, left: 48 } // bottom clears the legend

/**
 * View centre along one axis: centre the bounds [lo, hi] inside the padded
 * viewport when they fit at `zoom`, else follow `focus` (the root) without
 * scrolling past the bounds.
 */
function fitAxis(lo: number, hi: number, view: number, padLo: number, padHi: number, zoom: number, focus: number): number {
  if ((hi - lo) * zoom <= view - padLo - padHi) return (lo + hi) / 2 - (padLo - padHi) / 2 / zoom
  return Math.min(Math.max(focus, lo + (view / 2 - padLo) / zoom), hi - (view / 2 - padHi) / zoom)
}

const edgeId = (e: { fromUid: string; toUid: string; relation: string }) => `${e.fromUid}>${e.toUid}:${e.relation}`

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
    const withRef = graph.nodes.filter((n) => n.summary?.ref?.uid)
    return {
      nodes: withRef.map((n) => n.summary!.ref!.uid),
      edges: graph.edges.map((e) => ({ id: edgeId(e), from: e.fromUid, to: e.toUid })),
      width: nodeWidth(withRef.map((n) => n.summary!.ref!.name)),
    }
  }, [graph])
  const key = layoutInput ? layoutKey(layoutInput) : ''
  const [layout, setLayout] = useState<Layout & { key: string; width: number }>({ key: '', width: 0, pos: new Map(), routes: new Map() })
    const fittedRoot = useRef('')
  const inputRef = useRef(layoutInput)
  inputRef.current = layoutInput

  useEffect(() => {
    const input = inputRef.current
    if (!key || !input) return
    let alive = true
    layoutGraph(input).then(
      (l) => alive && setLayout({ ...l, key, width: input.width }),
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
  const [hoverNode, setHoverNode] = useState('')
  /** The cursor was moved with the keyboard: highlight its Relations like a hover. */
  const [kbCursor, setKbCursor] = useState(false)
  const byUid = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.summary?.ref?.uid ?? '', n])), [graph])
  const cursorUid = cursor && byUid.has(cursor) ? cursor : rootUid
  const W = layout.width

  // Fit the whole graph; when that would make it illegible, centre on the root
  // at the smallest legible zoom instead.
  const fit = useCallback(
    (duration = 200) => {
      const el = container.current
      const pos = layout.pos
      if (!el || pos.size === 0) return
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
      for (const p of pos.values()) {
        x0 = Math.min(x0, p.x)
        y0 = Math.min(y0, p.y)
        x1 = Math.max(x1, p.x + W)
        y1 = Math.max(y1, p.y + NODE_H)
      }
      const vw = el.clientWidth
      const vh = el.clientHeight
      const zx = (vw - FIT_PAD.left - FIT_PAD.right) / (x1 - x0)
      const zy = (vh - FIT_PAD.top - FIT_PAD.bottom) / (y1 - y0)
      const zoom = Math.max(FIT_MIN_ZOOM, Math.min(zx, zy, FIT_MAX_ZOOM))
      const r = pos.get(rootUid)
      const cx = fitAxis(x0, x1, vw, FIT_PAD.left, FIT_PAD.right, zoom, r ? r.x + W / 2 : (x0 + x1) / 2)
      const cy = fitAxis(y0, y1, vh, FIT_PAD.top, FIT_PAD.bottom, zoom, r ? r.y + NODE_H / 2 : (y0 + y1) / 2)
      void rf.setCenter(cx, cy, { zoom, duration })
    },
    [layout, W, rootUid, rf],
  )

  // Fit when a new root has been laid out, and again whenever the node set
  // changes (the stream may grow the graph) until the user pans or zooms.
  const userMoved = useRef(false)
  const fittedKey = useRef('')
  useEffect(() => {
    if (!rootUid || !layout.pos.has(rootUid) || fittedKey.current === layout.key) return
    const newRoot = fittedRoot.current !== rootUid
    fittedKey.current = layout.key
    if (newRoot) {
      fittedRoot.current = rootUid
      userMoved.current = false
      setCursor(rootUid)
      setKbCursor(false)
    }
    if (newRoot || !userMoved.current) requestAnimationFrame(() => fit(newRoot ? 0 : 200))
  }, [rootUid, layout, fit])

  // What is "hot": the hovered node, else the keyboard cursor once it moved.
  const focusUid = hoverNode || (kbCursor ? cursorUid : '')
  const related = useMemo(() => {
    const s = new Set<string>()
    if (!graph) return s
    for (const e of graph.edges) {
      const id = edgeId(e)
      if (id === hoverEdge || (focusUid && (e.fromUid === focusUid || e.toUid === focusUid))) {
        s.add(e.fromUid)
        s.add(e.toUid)
      }
    }
    return s
  }, [graph, focusUid, hoverEdge])
  const anyHot = related.size > 0

  const nodes: K8sFlowNode[] = useMemo(() => {
    if (!graph) return []
    const out: K8sFlowNode[] = []
    for (const n of graph.nodes) {
      const uid = n.summary?.ref?.uid ?? ''
      const p = layout.pos.get(uid)
      if (!p || !n.summary) continue
      out.push({
        id: uid,
        type: 'k8s',
        position: p,
        width: W,
        height: NODE_H,
        data: {
          summary: n.summary,
          outOfScope: n.outOfScope,
          isRoot: uid === graph.rootUid,
          isCursor: uid === cursorUid && (kbCursor || (focused && uid !== graph.rootUid)),
          faded: anyHot && !related.has(uid),
          width: W,
        },
        draggable: false,
        connectable: false,
      })
    }
    return out
  }, [graph, layout.pos, cursorUid, kbCursor, focused, anyHot, related, W])

  const edges: ElkFlowEdge[] = useMemo(() => {
    if (!graph) return []
    const seen = new Set<string>()
    const out: ElkFlowEdge[] = []
    for (const e of graph.edges) {
      const id = edgeId(e)
      if (seen.has(id) || !layout.pos.has(e.fromUid) || !layout.pos.has(e.toUid)) continue
      seen.add(id)
      const hot = id === hoverEdge || (!!focusUid && (e.fromUid === focusUid || e.toUid === focusUid))
      out.push({
        id,
        source: e.fromUid,
        target: e.toUid,
        type: 'elk',
        data: { points: layout.routes.get(id), relation: e.relation, hot, faded: anyHot && !hot },
        markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: hot ? 'var(--accent)' : 'var(--edge)' },
        zIndex: hot ? 1 : 0,
      })
    }
    return out
  }, [graph, layout.pos, layout.routes, focusUid, hoverEdge, anyHot])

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
      if (props.onUpdate) props.onUpdate({}, selFromSummary(n.summary))
      else tabActions.updateDock(tab.id, pane.id, {}, selFromSummary(n.summary))
    },
    [byUid, rootUid, tab.id, pane.id, props],
  )

  const ensureVisible = (uid: string) => {
    const p = layout.pos.get(uid)
    const el = container.current
    if (!p || !el) return
    const rect = el.getBoundingClientRect()
    const tl = rf.flowToScreenPosition({ x: p.x, y: p.y })
    const br = rf.flowToScreenPosition({ x: p.x + W, y: p.y + NODE_H })
    if (tl.x < rect.left || tl.y < rect.top || br.x > rect.right || br.y > rect.bottom) {
      void rf.setCenter(p.x + W / 2, p.y + NODE_H / 2, { zoom: rf.getZoom(), duration: 180 })
    }
  }

  const move = (dir: Dir) => {
    const boxes = [...layout.pos].map(([id, p]) => ({ id, x: p.x, y: p.y, w: W, h: NODE_H }))
    const next = nearestInDirection(boxes, cursorUid, dir)
    setKbCursor(true)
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
    { keys: ['0'], description: 'Fit graph to view', group: 'Graph', handler: () => fit() },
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
            <Button size="icon" variant="ghost" aria-label="Fit to view" onClick={() => fit()}>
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
            edgeTypes={edgeTypes}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            onNodeClick={onNodeClick}
            onNodeDoubleClick={onNodeDoubleClick}
            onEdgeMouseEnter={(_e, ed) => setHoverEdge(ed.id)}
            onEdgeMouseLeave={() => setHoverEdge('')}
            onMoveStart={(e) => {
              if (e) userMoved.current = true
            }}
            onNodeMouseEnter={(_e, n) => setHoverNode(n.id)}
            onNodeMouseLeave={() => setHoverNode('')}
            zoomOnDoubleClick={false}
            minZoom={0.1}
            maxZoom={2}
            attributionPosition="bottom-right"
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
