import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js'

export const NODE_H = 52
/** Node width bounds; the actual width fits the longest name in the graph. */
export const NODE_MIN_W = 232
export const NODE_MAX_W = 340
/** Approximate advance of the 12px mono font used for node names. */
const MONO_CHAR_W = 7.3
/** Horizontal chrome around the name: padding, health dot, gap, slack. */
const NAME_CHROME = 46

const elk = new ELK()

export interface Point {
  x: number
  y: number
}

export interface LayoutInput {
  nodes: string[]
  edges: Array<{ id: string; from: string; to: string }>
  /** Node width, shared by every node so the layers line up. */
  width: number
}

export interface Layout {
  pos: Map<string, Point>
  /** Orthogonal edge routes computed by elk (start, bends, end), by edge id. */
  routes: Map<string, Point[]>
}

/** Width that fits the longest name without truncating typical k8s names. */
export function nodeWidth(names: string[]): number {
  const longest = names.reduce((m, n) => Math.max(m, n.length), 0)
  const w = Math.ceil(longest * MONO_CHAR_W + NAME_CHROME)
  return Math.min(NODE_MAX_W, Math.max(NODE_MIN_W, Math.ceil(w / 8) * 8))
}

/** Stable key of the node/edge set: re-layout only when it changes. */
export function layoutKey(input: LayoutInput): string {
  return `${input.width}|` + [...input.nodes].sort().join(',') + '|' + input.edges.map((e) => e.id).sort().join(',')
}

/**
 * Layered, left-to-right layout (US-10.4) with orthogonal edge routing: edges
 * are drawn along elk's routes so they never cross through node boxes.
 */
export async function layoutGraph(input: LayoutInput): Promise<Layout> {
  const ids = new Set(input.nodes)
  const seen = new Set<string>()
  const edges = input.edges.filter((e) => {
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to || seen.has(e.id)) return false
    seen.add(e.id)
    return true
  })
  const graph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.spacing.nodeNodeBetweenLayers': '96',
      'elk.layered.spacing.edgeNodeBetweenLayers': '24',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '10',
      'elk.spacing.nodeNode': '16',
      'elk.spacing.edgeNode': '16',
      'elk.spacing.edgeEdge': '10',
      'elk.spacing.componentComponent': '48',
      'elk.layered.mergeEdges': 'true',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    },
    children: input.nodes.map((id) => ({ id, width: input.width, height: NODE_H })),
    edges: edges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  }
  const res = await elk.layout(graph)
  const pos = new Map<string, Point>()
  for (const c of res.children ?? []) pos.set(c.id, { x: c.x ?? 0, y: c.y ?? 0 })
  const routes = new Map<string, Point[]>()
  for (const e of res.edges ?? []) {
    const s = e.sections?.[0]
    if (!s) continue
    routes.set(e.id, [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map((p) => ({ x: p.x, y: p.y })))
  }
  return { pos, routes }
}
