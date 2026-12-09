import { useState } from 'react'
import { Play } from 'lucide-react'
import type { Command } from '@/gen/ketui/v1/commands_pb'
import { Dialog } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { useKeys, type BindingSpec } from '@/keys/keys'
import { cn } from '@/lib/utils'
import { commandsForAny, useCommands } from '@/store/commands'
import { useProtectionOfTargets } from '@/features/actions/protection'
import { ContextsSummary } from '@/features/dialogs/parts'
import { ui, useUi, type Overlay } from '@/store/ui'
import { previewArgv, requestRun, shellQuote } from './run'

const SCOPE = 'overlay:run-menu'

/**
 * `.`: the custom commands for the cursor row or the Selection (US-7.8). A command's key runs it;
 * ↑↓ / j k and ↵ work too.
 */
export function RunMenu() {
  const overlay = useUi((s) => s.overlay)
  if (overlay?.type !== 'run-menu') return null
  return <RunMenuBody o={overlay} />
}

function RunMenuBody({ o }: { o: Extract<Overlay, { type: 'run-menu' }> }) {
  const all = useCommands((s) => s.commands)
  // Mutating commands are hidden only when every target's Context is read-only.
  const { readOnly } = useProtectionOfTargets(o.targets)
  const cmds = commandsForAny(
    all,
    o.targets.map((t) => t.kind),
    readOnly,
  )
  const [cur, setCur] = useState(() => Math.max(0, cmds.findIndex((c) => c.available)))
  const run = (c: Command | undefined) => {
    if (!c || !c.available) return
    ui.close()
    requestRun(o.tabId, c, o.targets)
  }
  const move = (d: number) => {
    if (cmds.length) setCur((i) => (i + d + cmds.length) % cmds.length)
  }
  const bindings: BindingSpec[] = [
    { keys: ['arrowdown', 'j'], description: 'Next command', handler: () => move(1) },
    { keys: ['arrowup', 'k'], description: 'Previous command', handler: () => move(-1) },
    { keys: ['enter'], description: 'Run', handler: () => run(cmds[cur]) },
    // A command's own key wins over j / k (listed after them).
    ...cmds.filter((c) => c.key).map((c): BindingSpec => ({ keys: [c.key], description: c.label, handler: () => run(c) })),
  ]
  useKeys(SCOPE, bindings)

  const first = o.targets[0]
  const title = o.targets.length === 1 ? `${first.kind.kind.toLowerCase()}/${first.name}` : `${o.targets.length} selected resources`
  return (
    <Dialog open onOpenChange={(v) => !v && ui.close()} scope={SCOPE} top label="Run a command" className="w-[min(560px,calc(100vw-32px))]">
      <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5 text-sm">
        <Play className="size-3.5 text-accent" />
        <span className="text-fg-muted">Run on</span>
        <span className="mono truncate font-medium">{title}</span>
        {o.targets.length === 1 && first.namespace && <span className="truncate text-fg-subtle">({first.namespace})</span>}
        <span className="ml-auto shrink-0 text-2xs">
          <ContextsSummary targets={o.targets} />
        </span>
      </div>
      {cmds.length === 0 ? (
        <div className="px-4 py-6 text-center text-sm text-fg-muted" data-testid="run-menu-empty">
          No command applies here.
          <div className="mt-1 text-xs text-fg-subtle">
            Add one in <span className="mono">{useCommands.getState().path || '~/.config/ketui/commands.yaml'}</span>
          </div>
        </div>
      ) : (
        <ul role="listbox" aria-label="Commands" className="max-h-[min(420px,60vh)] overflow-y-auto p-1.5">
          {cmds.map((c, i) => (
            <li
              key={c.id}
              role="option"
              aria-selected={i === cur}
              aria-disabled={!c.available}
              data-command={c.id}
              className={cn('flex cursor-default items-center gap-2.5 rounded-md px-2 py-1.5 text-sm', i === cur && 'bg-bg-muted', !c.available && 'opacity-50')}
              onMouseEnter={() => setCur(i)}
              onClick={() => run(c)}
              title={c.available ? undefined : c.unavailableReason}
            >
              <span className="flex w-5 justify-center">{c.key ? <Kbd>{c.key}</Kbd> : null}</span>
              <span className="w-36 shrink-0 truncate">{c.label}</span>
              <span className="mono min-w-0 flex-1 truncate text-xs text-fg-subtle">
                {c.available ? shellQuote(previewArgv(c, first)) : c.unavailableReason}
              </span>
              {c.mutating && <span className="shrink-0 text-2xs text-fg-subtle">mutating</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center justify-between border-t border-border bg-bg-subtle px-3.5 py-2 text-xs text-fg-subtle">
        <span>key or ↵ runs · Esc closes</span>
        {useCommands.getState().error && <span className="text-error">commands.yaml is invalid</span>}
      </div>
    </Dialog>
  )
}
