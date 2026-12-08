import { memo } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { HealthDot } from '@/components/HealthDot'
import { healthName } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { NODE_H } from './layout'

export interface K8sNodeData extends Record<string, unknown> {
  summary: Summary
  outOfScope: boolean
  isRoot: boolean
  isCursor: boolean
  /** Another node or edge is hovered/focused and this one is not related to it. */
  faded: boolean
  width: number
}

export type K8sFlowNode = Node<K8sNodeData, 'k8s'>

// Edges are drawn along elk's routes, so handles only exist to satisfy xyflow.
const handleCls = '!h-px !w-px !min-w-0 !min-h-0 !border-0 !bg-transparent !opacity-0'

function K8sNodeImpl({ data }: NodeProps<K8sFlowNode>) {
  const s = data.summary
  const health = healthName(s.health)
  const kind = s.ref?.kind?.kind ?? ''
  const ns = s.ref?.namespace
  return (
    <div
      style={{ width: data.width, height: NODE_H }}
      className={cn(
        'relative flex flex-col justify-center gap-1 rounded-lg border px-3 transition-[box-shadow,opacity,border-color] duration-150',
        data.isRoot
          ? 'border-accent bg-[color-mix(in_oklab,var(--accent)_9%,var(--bg-elevated))] shadow-[0_0_0_3px_var(--accent-soft)]'
          : 'border-border-strong bg-bg-elevated shadow-[0_1px_2px_rgb(0_0_0/0.05)] hover:border-fg-subtle',
        health === 'error' && !data.isRoot && 'border-error/60',
        data.outOfScope && 'border-dashed bg-bg-subtle opacity-60',
        data.faded && 'opacity-45',
        data.isCursor && 'opacity-100 outline-2 outline-offset-2 outline-accent',
        s.deleting && 'opacity-40',
      )}
      title={`${kind} ${ns ? ns + '/' : ''}${s.ref?.name}${s.status ? '\n' + s.status : ''}`}
    >
      <Handle type="target" position={Position.Left} className={handleCls} isConnectable={false} />
      <div className="flex min-w-0 items-center gap-1.5 leading-none">
        <span
          className={cn(
            'shrink-0 text-[9.5px] font-semibold uppercase tracking-[0.07em]',
            data.isRoot ? 'text-accent' : 'text-fg-subtle',
          )}
        >
          {kind}
        </span>
        {data.outOfScope && ns && (
          <span className="mono truncate rounded-sm border border-border px-1 text-[9.5px] leading-[13px] text-fg-muted">{ns}</span>
        )}
        {s.status && <span className="ml-auto min-w-0 truncate pl-2 text-[10.5px] text-fg-subtle">{s.status}</span>}
      </div>
      <div className="flex min-w-0 items-center gap-1.5">
        <HealthDot health={health} pulse />
        <span className={cn('mono truncate text-[12px] leading-4 text-fg', data.isRoot && 'font-medium')}>{s.ref?.name}</span>
      </div>
      <Handle type="source" position={Position.Right} className={handleCls} isConnectable={false} />
    </div>
  )
}

export const K8sNode = memo(K8sNodeImpl)
