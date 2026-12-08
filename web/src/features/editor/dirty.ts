/**
 * Tiny registry of edit panes with unsaved changes (no Monaco import, so the
 * dock container can check it before closing a pane without loading Monaco).
 */
const dirty = new Set<string>()

export function setDockPaneDirty(dockId: string, isDirty: boolean) {
  if (isDirty) dirty.add(dockId)
  else dirty.delete(dockId)
}

export function isDockPaneDirty(dockId: string): boolean {
  return dirty.has(dockId)
}

/** Asks before discarding unsaved edits. Returns true when it's OK to close. */
export function confirmDiscard(dockId: string): boolean {
  if (!dirty.has(dockId)) return true
  const ok = window.confirm('Discard unsaved edits?')
  if (ok) dirty.delete(dockId)
  return ok
}
