import type { Kind } from '@/gen/ketui/v1/types_pb'
import type { Tab } from './tabs'

/**
 * Which Contexts a Tab shows (user-specs US-3.5), and the answers callers need about them. A
 * one-Context Tab and a fleet Tab are the same shape here: callers never pick between "the
 * Context" and "every member" themselves.
 */
export interface TabScope {
  /** Every Context, the home one first. */
  contexts: readonly string[]
  /** The home Context: a fleet's first member. Kinds' columns and the Layout come from it. */
  home: string
  /** Several Contexts: rows name their Context, per-Context views (Problems badge) step aside. */
  fleet: boolean
  /** `prod-eu`, or `prod-eu +2` for a fleet. */
  label: string
  /** The members, for a tooltip; undefined for one Context. */
  title: string | undefined
  /** Identity of the list of Contexts (names joined by newlines, which no name contains): two scopes with the same key show the same clusters. */
  key: string
}

/** The scope of a Tab, or of anything stored with the same fields (a page visit). */
export function scopeOf(t: Pick<Tab, 'context' | 'fleet'>): TabScope {
  const contexts = t.fleet ?? [t.context]
  const fleet = contexts.length > 1
  return {
    contexts,
    home: contexts[0] ?? '',
    fleet,
    label: fleet ? `${contexts[0]} +${contexts.length - 1}` : contexts[0],
    title: fleet ? `Fleet: ${contexts.join(', ')}` : undefined,
    key: contexts.join('\n'),
  }
}

/** Normalises a member list: unique, non-empty; a single Context is not a fleet (undefined). */
export function fleetOf(contexts: readonly string[]): string[] | undefined {
  const list = [...new Set(contexts.filter(Boolean))]
  return list.length > 1 ? list : undefined
}

/**
 * The kinds a scope offers (Command Bar, `:kind`): every member's, the home Context's first, each
 * kind once (by group and kind). A fleet Tab can open a kind only some members have.
 */
export function scopeKinds(scope: TabScope, byContext: Readonly<Record<string, Kind[] | undefined>>): Kind[] {
  const seen = new Set<string>()
  const out: Kind[] = []
  for (const c of scope.contexts) {
    for (const k of byContext[c] ?? []) {
      const id = `${k.group}/${k.kind}`
      if (seen.has(id)) continue
      seen.add(id)
      out.push(k)
    }
  }
  return out
}

/** The namespaces a scope offers: every member's, sorted; undefined until one member's are known. */
export function scopeNamespaces(scope: TabScope, byContext: Readonly<Record<string, string[] | undefined>>): string[] | undefined {
  const lists = scope.contexts.map((c) => byContext[c]).filter((l): l is string[] => !!l)
  return lists.length ? [...new Set(lists.flat())].sort() : undefined
}

/** The Namespace Scope in words. */
export function scopeText(namespaces: readonly string[]): string {
  return namespaces.length ? namespaces.join(', ') : 'all namespaces'
}
