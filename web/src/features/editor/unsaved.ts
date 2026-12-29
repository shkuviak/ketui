/**
 * The dock panes that hold unsaved edits. Kept apart from the edit session, so that the dock and the
 * Tabs can ask before closing a pane without loading what the session needs.
 */
const holders = new Map<string, () => boolean>()

/** Declares a dock pane that can hold unsaved edits. Leaving the page asks too. Returns the way out. */
export function holdsUnsaved(dockId: string, isDirty: () => boolean): () => void {
  const beforeUnload = (e: BeforeUnloadEvent) => {
    if (isDirty()) e.preventDefault()
  }
  holders.set(dockId, isDirty)
  window.addEventListener('beforeunload', beforeUnload)
  return () => {
    if (holders.get(dockId) === isDirty) holders.delete(dockId)
    window.removeEventListener('beforeunload', beforeUnload)
  }
}

/** Asks `question` if one of these dock panes has unsaved edits. True = they may go. */
export function mayDiscard(panes: ReadonlyArray<{ id: string }>, question = 'Discard unsaved edits?'): boolean {
  return !panes.some((p) => holders.get(p.id)?.()) || window.confirm(question)
}
