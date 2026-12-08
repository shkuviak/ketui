import { X } from 'lucide-react'
import type { ActionDef, ActionId } from '@/features/actions/actions'
import { cn } from '@/lib/utils'

const SHORT: Partial<Record<ActionId, string>> = {
  delete: 'delete',
  restart: 'restart',
  logs: 'logs',
  scale: 'scale',
  'copy-name': 'copy',
  'copy-ref': 'copy refs',
}

const ORDER: ActionId[] = ['delete', 'restart', 'logs', 'scale', 'copy-name', 'copy-ref']

function keyLabel(k: string) {
  return k === 'ctrl+d' ? 'Ctrl+D' : k === 'C' ? 'Shift+C' : k
}

/**
 * Slim bar under the pane header while rows are marked (user-specs §7.6):
 * "3 selected · Ctrl+D delete · r restart · l logs · s scale · c copy · Esc clear".
 */
export function SelectionBar(p: { count: number; hidden: number; actions: ActionDef[]; readOnly: boolean; onAction: (id: ActionId) => void; onClear: () => void }) {
  const acts = p.actions.filter((a) => !(p.readOnly && a.mutating)).sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id))
  return (
    <div className="flex h-7 shrink-0 items-center gap-2.5 overflow-hidden border-b border-accent/25 bg-accent-soft px-3 text-xs" role="toolbar" aria-label="Selection">
      <span className="shrink-0 font-semibold text-accent tabular-nums">{p.count.toLocaleString()} selected</span>
      {p.hidden > 0 && <span className="shrink-0 text-fg-subtle">({p.hidden.toLocaleString()} hidden by filter)</span>}
      {acts.map((a) => (
        <button
          key={a.id}
          type="button"
          tabIndex={-1}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => p.onAction(a.id)}
          className={cn('flex shrink-0 items-center gap-1 rounded px-1 text-fg-muted hover:bg-bg/60 hover:text-fg', a.id === 'delete' && 'hover:text-error')}
        >
          <span className="text-fg-subtle">·</span>
          <span className="mono font-medium text-fg">{keyLabel(a.keys[0])}</span>
          {SHORT[a.id] ?? a.label.toLowerCase()}
        </button>
      ))}
      <span className="flex-1" />
      <button type="button" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()} onClick={p.onClear} className="flex shrink-0 items-center gap-1 rounded px-1 text-fg-muted hover:bg-bg/60 hover:text-fg">
        <span className="mono font-medium text-fg">Esc</span> clear
        <X className="size-3" />
      </button>
    </div>
  )
}
