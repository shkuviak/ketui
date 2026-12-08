import { memo } from 'react'
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react'
import { cn } from '@/lib/utils'
import type { Point } from './layout'
import { RADIUS, roundedPath } from './path'

export interface ElkEdgeData extends Record<string, unknown> {
  /** elk's orthogonal route: start, bends, end. */
  points?: Point[]
  relation: string
  /** Related to the hovered/focused node or hovered itself: accent + label. */
  hot: boolean
  /** Something else is hot: recede. */
  faded: boolean
}

export type ElkFlowEdge = Edge<ElkEdgeData, 'elk'>

function ElkEdgeImpl(props: EdgeProps<ElkFlowEdge>) {
  const { data, markerEnd, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition } = props
  const pts = data?.points
  const path =
    pts && pts.length >= 2
      ? roundedPath(pts)
      : getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: RADIUS })[0]
  const end = pts && pts.length >= 2 ? pts[pts.length - 1] : { x: targetX, y: targetY }
  const hot = !!data?.hot
  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={markerEnd}
        interactionWidth={12}
        className={cn('ketui-edge', hot && 'ketui-edge-hot', data?.faded && 'ketui-edge-faded')}
      />
      {hot && data?.relation && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-none absolute rounded-sm border border-border bg-bg-elevated px-1 font-mono text-[10px] leading-[14px] text-fg-muted shadow-sm"
            style={{ transform: `translate(-100%, -100%) translate(${end.x - 10}px, ${end.y - 4}px)` }}
          >
            {data.relation}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
}

export const ElkEdge = memo(ElkEdgeImpl)
