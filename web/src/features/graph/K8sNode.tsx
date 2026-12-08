import { memo } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { HealthDot } from '@/components/HealthDot'
import { healthName } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { NODE_H, NODE_W } from './layout'

export interface K8sNodeData extends Record<string, unknown> {
  summary: Summary
  outOfScope: boolean
  isRoot: boolean
  isCursor: boolean
}

export type K8sFlowNode = Node<K8sNodeData, 'k8s'>

const handleCls = '!h-1.5 !w-1.5 !min-w-0 !min-h-0 !border-0 !bg-transparent'

function K8sNodeImpl({ data, selected }: NodeProps<K8sFlowNode>) {
  const s = data.summary
  const health = healthName(s.health)
  const kind = s.ref?.kind?.kind ?? ''
  return (
    <div
      style={{ width: NODE_W, height: NODE_H }}
      className={cn(
        'group relative flex flex-col justify-center rounded-lg border bg-bg-elevated px-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[box-shadow,opacity,border-color] duration-150',
        data.isRoot ? 'border-accent/70 ring-1 ring-accent/30' : 'border-border-strong',
        data.outOfScope && 'border-dashed opacity-55',
        health === 'error' && !data.isRoot && 'border-error/50',
        data.isCursor && 'ring-2 ring-accent/70 ring-offset-1 ring-offset-bg opacity-100',
        selected && !data.isCursor && 'ring-1 ring-accent/40',
        s.deleting && 'opacity-40',
      )}
      title={`${kind} ${s.ref?.namespace ? s.ref.namespace + '/' : ''}${s.ref?.name}\n${s.status}`}
    >
      <Handle type="target" position={Position.Left} className={handleCls} isConnectable={false} />
      <div className="flex items-center gap-1.5 leading-none">
        <span className="text-[9.5px] font-semibold uppercase tracking-[0.06em] text-fg-subtle">{kind}</span>
        {data.outOfScope && s.ref?.namespace && (
          <span className="truncate rounded-sm bg-bg-muted px-1 text-[9.5px] leading-[13px] text-fg-muted">{s.ref.namespace}</span>
        )}
        {data.isRoot && <span className="ml-auto text-[9px] font-medium uppercase tracking-wide text-accent">root</span>}
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-1.5">
        <HealthDot health={health} pulse />
        <span className="mono truncate text-[11.5px] leading-[15px] text-fg">{s.ref?.name}</span>
        {s.status && <span className="ml-auto shrink-0 truncate pl-1 text-[10px] text-fg-subtle max-w-[72px]">{s.status}</span>}
      </div>
      <Handle type="source" position={Position.Right} className={handleCls} isConnectable={false} />
    </div>
  )
}

export const K8sNode = memo(K8sNodeImpl)
