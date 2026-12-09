import type { KindId } from '@/lib/k8s'
import type { SelRef, Tab } from './tabs'

/**
 * What a Tab's Primary Pane shows, as one step of its back history (US-5.4, US-5.7): the kind (or a
 * Primary view such as Problems), the Namespace Scope, the Primary Pane's own namespace override,
 * its filter and the selected resource. Going back to a page brings all of it back, Namespace
 * Scope included.
 */
export interface Page {
  kind: KindId
  namespaces: string[]
  /** The Primary Pane's namespace override (a drilled-in resource outside the scope). */
  override?: string[]
  /** Undefined = the Layout's default filter. */
  filter?: string
  selected?: SelRef
}

/** Pages kept in a Tab's back history. */
export const HISTORY_CAP = 50

/** The page a Tab shows now. */
export function currentPage(t: Tab): Page {
  return { kind: t.primary.kind, namespaces: t.namespaces, override: t.overrides.primary?.namespaces, filter: t.primary.filter, selected: t.selection.primary }
}

/**
 * The Tab fields that show `page`: a fresh start for everything that belongs to the page before
 * (Pane selections and filters, Layout edit mode, focus). Linked Panes' overrides are kept.
 */
function show(t: Tab, page: Page): Pick<Tab, 'primary' | 'namespaces' | 'overrides' | 'selection' | 'filters' | 'edit' | 'focus'> {
  const overrides = { ...t.overrides }
  if (page.override) overrides.primary = { namespaces: page.override }
  else delete overrides.primary
  return {
    primary: { kind: page.kind, filter: page.filter },
    namespaces: page.namespaces,
    overrides,
    selection: page.selected ? { primary: page.selected } : {},
    filters: {},
    edit: null,
    focus: 'primary',
  }
}

/** Navigates to `page`, pushing the current one on the back history (or replacing it with `push: false`). */
export function go(t: Tab, page: Page, push = true): Partial<Tab> {
  return { ...show(t, page), history: push ? [...t.history, currentPage(t)].slice(-HISTORY_CAP) : t.history }
}

/** Goes back `steps` pages (at least one, at most the whole history); null when there is none. */
export function back(t: Tab, steps = 1): Partial<Tab> | null {
  const n = Math.min(Math.max(1, steps), t.history.length)
  const page = t.history[t.history.length - n]
  if (!page) return null
  return { ...show(t, page), history: t.history.slice(0, -n) }
}

function sameScope(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i])
}

/** Whether going back to `page` changes the Namespace Scope of the page after it (`next`). */
export function changesScope(page: Page, next: Pick<Page, 'namespaces'>): boolean {
  return !sameScope(page.namespaces, next.namespaces)
}

/** `kube-system`, `a, b`, `all namespaces`. */
export function scopeLabel(namespaces: string[]): string {
  return namespaces.length ? namespaces.join(', ') : 'all namespaces'
}

/** Changing the Namespace Scope is a step of its own: same kind and filter, no selection. */
export function withScope(t: Tab, namespaces: string[]): Page | null {
  if (sameScope(t.namespaces, namespaces)) return null
  return { kind: t.primary.kind, namespaces, filter: t.primary.filter }
}
