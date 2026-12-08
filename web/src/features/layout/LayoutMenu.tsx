import { ChevronDown, LayoutPanelLeft } from 'lucide-react'
import { Tip } from '@/components/ui/tooltip'
import { ui } from '@/store/ui'
import type { EffectiveLayout } from './state'

/** The Layout preset name in the Primary Pane header, with a "modified" dot; opens the Layout menu. */
export function LayoutBadge({ tabId, eff }: { tabId: string; eff: EffectiveLayout }) {
  if (!eff.preset) return null
  void tabId
  return (
    <Tip content={eff.modified ? 'Layout modified in this Tab — click for Save / Revert' : 'Layout preset — click for the Layout menu (Alt L cycles)'}>
      <button
        type="button"
        tabIndex={-1}
        data-layout-badge
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => ui.open({ type: 'command', initial: 'layout ' })}
        className="flex h-5 shrink-0 items-center gap-1 rounded-md border border-border px-1.5 text-2xs text-fg-muted transition-colors hover:border-border-strong hover:bg-bg-muted hover:text-fg"
      >
        <LayoutPanelLeft className="size-3" />
        <span className="mono">{eff.preset}</span>
        {eff.modified && <span className="size-1.5 rounded-full bg-warning" aria-label="modified" />}
        <ChevronDown className="size-3 opacity-60" />
      </button>
    </Tip>
  )
}
