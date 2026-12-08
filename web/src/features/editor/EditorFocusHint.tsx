import { cn } from '@/lib/utils'

/** Toolbar hint showing how to enter / leave the editor. */
export function EditorFocusHint({ inEditor, onEnter, label = 'focus editor' }: { inEditor: boolean; onEnter: () => void; label?: string }) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => !inEditor && onEnter()}
      className={cn(
        'inline-flex h-5 items-center gap-1 rounded px-1.5 text-2xs font-medium transition-colors',
        inEditor ? 'cursor-default bg-accent-soft text-accent' : 'text-fg-subtle hover:bg-bg-muted hover:text-fg',
      )}
      title={inEditor ? 'Keys go to the editor. Esc returns to the pane.' : `Enter or i: ${label}`}
    >
      {inEditor ? (
        <>
          <span className="size-1.5 rounded-full bg-accent" /> in editor <Kbd>Esc</Kbd> leave
        </>
      ) : (
        <>
          <Kbd>↵</Kbd> {label}
        </>
      )}
    </button>
  )
}

function Kbd({ children }: { children: React.ReactNode }) {
  return <span className="mono rounded border border-border bg-bg px-1 text-[10px] leading-4 text-fg-muted">{children}</span>
}
