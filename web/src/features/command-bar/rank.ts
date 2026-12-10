import { fuzzyScore } from '@/lib/fuzzy'
import type { Kind } from '@/gen/ketui/v1/types_pb'
import { findKind } from '@/lib/k8s'

export type ItemGroup = 'Recent' | 'Kinds' | 'Resources' | 'Commands' | 'Layout' | 'Contexts' | 'Namespaces' | 'Investigation'

export interface PaletteItem {
  /** Stable id, also the recency key. */
  id: string
  group: Exclude<ItemGroup, 'Recent'>
  title: string
  subtitle?: string
  /** Extra strings the query may match (short names, aliases). */
  keywords?: string[]
  /** Shortcut hint shown on the right. */
  hint?: string
  /** Static boost (e.g. exact k9s command match). */
  boost?: number
  run: () => void
}

export interface Ranked {
  item: PaletteItem
  score: number
}

/** Recency: id → last-used time. */
export type Recents = Record<string, number>

const groupWeight: Record<PaletteItem['group'], number> = { Kinds: 30, Commands: 20, Layout: 18, Investigation: 17, Contexts: 15, Namespaces: 10, Resources: 0 }

/**
 * Ranks palette items for a query: best fuzzy score over title and keywords,
 * a small group weight, and a recency boost so recently used entries rank
 * first (US-6.4). With an empty query, recents come first in recency order.
 */
export function rankItems(items: PaletteItem[], query: string, recents: Recents, now = Date.now(), limit = 60): Ranked[] {
  const q = query.trim()
  const out: Ranked[] = []
  for (const item of items) {
    let best = q ? fuzzyScore(q, item.title) : 0
    if (q) {
      for (const k of item.keywords ?? []) {
        const s = fuzzyScore(q, k)
        if (s > best) best = s
      }
      if (best < 0) continue
    }
    const used = recents[item.id]
    const ageH = used ? (now - used) / 3_600_000 : Infinity
    // Up to +400 for something used a minute ago, decaying over ~2 days.
    const recency = used ? 400 / (1 + ageH / 6) : 0
    const score = (q ? best : 0) + recency + (item.boost ?? 0) + groupWeight[item.group] * (q ? 1 : 0.01)
    out.push({ item, score })
  }
  out.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title))
  return out.slice(0, limit)
}

export function touchRecent(recents: Recents, id: string, now = Date.now(), max = 50): Recents {
  const next: Recents = { ...recents, [id]: now }
  const ids = Object.keys(next)
  if (ids.length > max) {
    ids.sort((a, b) => next[b] - next[a])
    for (const old of ids.slice(max)) delete next[old]
  }
  return next
}

// ---------- k9s syntax ----------

export type ParsedCommand =
  | { type: 'kind'; kind: Kind; namespace?: string }
  | { type: 'context'; query: string }
  | { type: 'namespace'; namespace: string }
  | { type: 'rename'; name: string }
  | { type: 'theme'; theme: string }
  | { type: 'protect'; on: boolean; readOnly?: boolean }
  | { type: 'layout'; arg: string }
  | { type: 'inv'; sub: string; arg: string }
  | { type: 'none' }

/**
 * Parses k9s-style input: `:pods`, `:deploy payments`, `:ctx staging`,
 * `:ns payments`, `:rename name`, `:theme dark`, `:protect`, `:unprotect`, `:layout [preset|edit|save-as name]`,
 * `:inv start|stop|note|pin|copy …` (investigation journal).
 * The leading colon is optional.
 */
export function parseCommand(input: string, kinds: Kind[]): ParsedCommand {
  const text = input.trim().replace(/^:/, '').trim()
  if (!text) return { type: 'none' }
  const [head, ...rest] = text.split(/\s+/)
  const arg = rest.join(' ')
  const h = head.toLowerCase()
  if (h === 'ctx' || h === 'context' || h === 'contexts') return { type: 'context', query: arg }
  if (h === 'rename' && arg) return { type: 'rename', name: arg }
  if (h === 'theme' && arg) return { type: 'theme', theme: arg.toLowerCase() }
  if (h === 'protect') return { type: 'protect', on: true, readOnly: /read-?only|ro/.test(arg) }
  if (h === 'unprotect') return { type: 'protect', on: false }
  if (h === 'layout' || h === 'layouts') return { type: 'layout', arg }
  if (h === 'inv' || h === 'investigation') return { type: 'inv', sub: (rest[0] ?? '').toLowerCase(), arg: rest.slice(1).join(' ') }
  if ((h === 'ns' || h === 'namespace') && rest.length === 1) return { type: 'namespace', namespace: rest[0] }
  const kind = findKindExact(kinds, h)
  if (kind) return { type: 'kind', kind, namespace: rest[0] }
  return { type: 'none' }
}

/** Kind lookup for commands: plural, singular, short name or Kind name (exact, case-insensitive). */
export function findKindExact(kinds: Kind[], q: string): Kind | undefined {
  const s = q.toLowerCase()
  return (
    kinds.find((k) => k.resource === s || k.kind.toLowerCase() === s || k.shortNames.includes(s) || `${k.resource}.${k.group}` === s) ??
    // tolerate singular forms of plurals ("pod", "deployment")
    kinds.find((k) => k.resource === `${s}s` || k.resource === `${s}es`) ??
    (s.length >= 3 ? findKind(kinds, s) : undefined)
  )
}
