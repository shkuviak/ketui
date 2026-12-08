import { parse, parseDocument } from 'yaml'

export type Path = Array<string | number>

export type Change = { op: 'set'; path: Path; value: unknown } | { op: 'delete'; path: Path }

/** Paths that belong to the server and must never be carried over from an edit. */
const IGNORED: Path[] = [['metadata', 'resourceVersion'], ['metadata', 'managedFields'], ['metadata', 'generation'], ['status']]

function isIgnored(path: Path): boolean {
  return IGNORED.some((ig) => ig.length <= path.length && ig.every((seg, i) => path[i] === seg))
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]))
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]))
  }
  return false
}

/** Changes that turn `from` into `to`. Objects recurse; arrays and scalars are replaced whole. */
export function diffObjects(from: unknown, to: unknown, path: Path = []): Change[] {
  if (isIgnored(path) && path.length) return []
  if (deepEqual(from, to)) return []
  if (isPlainObject(from) && isPlainObject(to)) {
    const out: Change[] = []
    for (const k of Object.keys(to)) {
      const p = [...path, k]
      if (isIgnored(p)) continue
      if (!(k in from)) out.push({ op: 'set', path: p, value: to[k] })
      else out.push(...diffObjects(from[k], to[k], p))
    }
    for (const k of Object.keys(from)) {
      const p = [...path, k]
      if (!(k in to) && !isIgnored(p)) out.push({ op: 'delete', path: p })
    }
    return out
  }
  return [{ op: 'set', path, value: to }]
}

function getIn(obj: unknown, path: Path): unknown {
  let cur = obj
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string | number, unknown>)[seg]
  }
  return cur
}

export interface MergeResult {
  /** The latest cluster YAML with the user's edits re-applied. */
  text: string
  /** The user's changes that were re-applied. */
  changes: Change[]
  /** Paths changed both by the user and in the cluster (the user's value wins). */
  overlaps: string[]
}

/**
 * 3-way structural merge for the edit-conflict flow (US-7.1): takes the edits
 * made from `original` to `mine` and applies them on top of `current`,
 * preserving the formatting/key order of `current`.
 * Throws if any of the three documents is not valid YAML.
 */
export function mergeEdits(original: string, mine: string, current: string): MergeResult {
  const o = parse(original) as unknown
  const m = parse(mine) as unknown
  const c = parse(current) as unknown
  const changes = diffObjects(o, m)
  const doc = parseDocument(current)
  if (doc.errors.length) throw doc.errors[0]
  const overlaps: string[] = []
  for (const ch of changes) {
    const before = getIn(o, ch.path)
    const now = getIn(c, ch.path)
    if (!deepEqual(before, now)) {
      const mineVal = ch.op === 'set' ? ch.value : undefined
      if (!deepEqual(mineVal, now)) overlaps.push(ch.path.join('.'))
    }
    if (ch.path.length === 0) {
      // Whole document replaced (e.g. not an object): nothing to merge structurally.
      return { text: mine, changes, overlaps }
    }
    if (ch.op === 'set') doc.setIn(ch.path, doc.createNode(ch.value))
    else if (doc.hasIn(ch.path)) doc.deleteIn(ch.path)
  }
  return { text: doc.toString(), changes, overlaps }
}
