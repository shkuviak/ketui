import ELK from 'elkjs/lib/elk.bundled.js'

export const NODE_W = 208
export const NODE_H = 46

const elk = new ELK()

export interface LayoutInput {
  nodes: string[]
  edges: Array<{ id: string; from: string; to: string }>
}

/** Stable key of the node/edge set: re-layout only when it changes. */
export function layoutKey(input: LayoutInput): string {
  return [...input.nodes].sort().join(',') + '|' + input.edges.map((e) => e.id).sort().join(',')
}

/** Layered, left-to-right layout (US-10.4). Returns top-left positions by node id. */
export async function layoutGraph(input: LayoutInput): Promise<Map<string, { x: number; y: number }>> {
  const ids = new Set(input.nodes)
  const res = await elk.layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.layered.spacing.nodeNodeBetweenLayers': '72',
      'elk.spacing.nodeNode': '18',
      'elk.spacing.componentComponent': '40',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.edgeRouting': 'ORTHOGONAL',
    },
    children: input.nodes.map((id) => ({ id, width: NODE_W, height: NODE_H })),
    edges: input.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to).map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  })
  const out = new Map<string, { x: number; y: number }>()
  for (const c of res.children ?? []) out.set(c.id, { x: c.x ?? 0, y: c.y ?? 0 })
  return out
}
