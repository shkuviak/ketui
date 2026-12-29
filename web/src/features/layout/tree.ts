/**
 * Pure operations on the Layout tree (proto `LayoutNode`, technical-specs §5.1 / §8.4.1).
 *
 * Every operation returns a new tree and leaves its input untouched. Sizes are percentages
 * summing to 100 per split. Pane ids are unique within a preset and referenced by `source`.
 */
import { create, equals, fromJson, toJson, type JsonValue } from '@bufbuild/protobuf'
import {
  LayoutNodeSchema,
  LayoutPaneSchema,
  LayoutSortSchema,
  LayoutSplitSchema,
  SplitDirection,
  type LayoutNode,
  type LayoutPane,
  type LayoutSplit,
} from '@/gen/ketui/v1/services_pb'

export type Dir = 'row' | 'column'
export type Edge = 'left' | 'right' | 'top' | 'bottom'
export type Arrow = 'left' | 'right' | 'up' | 'down'
/** Child indexes from the root to a node. */
export type Path = number[]

export const VIEWS = ['primary', 'relation', 'containers', 'logs', 'yaml', 'describe', 'graph', 'metrics'] as const
export type ViewName = (typeof VIEWS)[number]
/** Views whose rows can be a source for other Panes. */
export const TABLE_VIEWS: ReadonlySet<string> = new Set(['primary', 'relation', 'containers'])
export const MAX_PANES = 8
/** Smallest size a child keeps when resizing (percent). */
export const MIN_SIZE = 8
export const PRESET_NAME_RE = /^[a-z0-9-]{1,32}$/

export type PaneInit = Partial<Omit<LayoutPane, '$typeName' | 'sort'>> & { sort?: { column: string; desc?: boolean } }

// ---------- construction ----------

export function mkPane(init: PaneInit): LayoutNode {
  const { sort, ...rest } = init
  const value = create(LayoutPaneSchema, { ...rest, ...(sort ? { sort: create(LayoutSortSchema, sort) } : {}) })
  return create(LayoutNodeSchema, { node: { case: 'pane', value } })
}

export function mkSplit(dir: Dir, sizes: number[], children: LayoutNode[]): LayoutNode {
  const value = create(LayoutSplitSchema, { direction: dir === 'row' ? SplitDirection.ROW : SplitDirection.COLUMN, sizes, children })
  return create(LayoutNodeSchema, { node: { case: 'split', value } })
}

function withPane(p: LayoutPane): LayoutNode {
  return create(LayoutNodeSchema, { node: { case: 'pane', value: p } })
}

function withSplit(s: LayoutSplit): LayoutNode {
  return create(LayoutNodeSchema, { node: { case: 'split', value: s } })
}

export function paneOf(n: LayoutNode | undefined): LayoutPane | undefined {
  return n?.node.case === 'pane' ? n.node.value : undefined
}

export function splitOf(n: LayoutNode | undefined): LayoutSplit | undefined {
  return n?.node.case === 'split' ? n.node.value : undefined
}

export function dirOf(s: LayoutSplit): Dir {
  return s.direction === SplitDirection.COLUMN ? 'column' : 'row'
}

// ---------- queries ----------

/** Panes in depth-first order. */
export function leaves(root: LayoutNode | undefined): LayoutPane[] {
  const out: LayoutPane[] = []
  const walk = (n: LayoutNode | undefined) => {
    if (!n) return
    const p = paneOf(n)
    if (p) out.push(p)
    else splitOf(n)?.children.forEach(walk)
  }
  walk(root)
  return out
}

export function findPane(root: LayoutNode | undefined, id: string): LayoutPane | undefined {
  return leaves(root).find((p) => p.id === id)
}

export function primaryPane(root: LayoutNode | undefined): LayoutPane | undefined {
  return leaves(root).find((p) => p.view === 'primary')
}

export function pathOf(root: LayoutNode, id: string): Path | undefined {
  const walk = (n: LayoutNode, path: Path): Path | undefined => {
    const p = paneOf(n)
    if (p) return p.id === id ? path : undefined
    const s = splitOf(n)
    if (!s) return undefined
    for (let i = 0; i < s.children.length; i++) {
      const r = walk(s.children[i], [...path, i])
      if (r) return r
    }
    return undefined
  }
  return walk(root, [])
}

export function nodeAt(root: LayoutNode, path: Path): LayoutNode | undefined {
  let n: LayoutNode | undefined = root
  for (const i of path) n = splitOf(n)?.children[i]
  return n
}

/** Replaces the node at `path` (immutably). */
export function replaceAt(root: LayoutNode, path: Path, node: LayoutNode): LayoutNode {
  if (!path.length) return node
  const s = splitOf(root)
  if (!s) return root
  const [i, ...rest] = path
  const children = s.children.map((c, j) => (j === i ? replaceAt(c, rest, node) : c))
  return withSplit({ ...s, children })
}

/** Is this a view whose rows can drive other Panes? */
export function isTableView(view: string): boolean {
  return TABLE_VIEWS.has(view)
}

/**
 * The Pane a Pane follows (technical-specs §5.1): its explicit `source`, else the nearest table
 * Pane before it in depth-first order, else the Primary Pane. The Primary Pane follows nothing.
 */
export function effectiveSource(root: LayoutNode | undefined, id: string): string | undefined {
  const list = leaves(root)
  const idx = list.findIndex((p) => p.id === id)
  if (idx < 0) return undefined
  const me = list[idx]
  if (me.view === 'primary') return undefined
  if (me.source) return me.source
  for (let i = idx - 1; i >= 0; i--) if (isTableView(list[i].view)) return list[i].id
  const primary = list.find((p) => p.view === 'primary')
  return primary && primary.id !== id ? primary.id : undefined
}

/** Source chain of a Pane, nearest first, stopping at the Primary Pane or a cycle. */
export function sourceChain(root: LayoutNode | undefined, id: string): string[] {
  const out: string[] = []
  const seen = new Set([id])
  let cur = effectiveSource(root, id)
  while (cur && !seen.has(cur)) {
    out.push(cur)
    seen.add(cur)
    cur = effectiveSource(root, cur)
  }
  return out
}

/** "some other Pane has this Pane as its source" (the derived `drives_next`). */
export function drivesNext(root: LayoutNode | undefined, id: string): boolean {
  return leaves(root).some((p) => p.id !== id && effectiveSource(root, p.id) === id)
}

export function equalTrees(a: LayoutNode | undefined, b: LayoutNode | undefined): boolean {
  if (!a || !b) return a === b
  return equals(LayoutNodeSchema, a, b)
}

// ---------- ids ----------

/** A fresh pane id derived from `base` ("logs", "logs-2", …). */
export function newPaneId(root: LayoutNode | undefined, base: string): string {
  const taken = new Set(leaves(root).map((p) => p.id))
  const clean = (base || 'pane').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'pane'
  if (!taken.has(clean)) return clean
  for (let i = 2; ; i++) if (!taken.has(`${clean}-${i}`)) return `${clean}-${i}`
}

// ---------- sizes ----------

/** Normalises sizes to percentages summing to 100 (equal shares when unusable). */
export function normalizeSizes(sizes: number[], n: number): number[] {
  if (sizes.length !== n || sizes.some((s) => !(s > 0))) return Array.from({ length: n }, () => round(100 / n))
  const sum = sizes.reduce((a, b) => a + b, 0)
  return sizes.map((s) => round((s / sum) * 100))
}

function round(x: number) {
  return Math.round(x * 100) / 100
}

// ---------- edits ----------

/**
 * Splits the Pane `id`: `row` puts `added` to its right, `column` below it. When the parent split
 * already runs in that direction the new Pane joins it (taking half of the Pane's share).
 */
export function split(root: LayoutNode, id: string, dir: Dir, added: LayoutNode): LayoutNode {
  const path = pathOf(root, id)
  if (!path) return root
  return insertNear(root, path, dir, 'after', added)
}

function insertNear(root: LayoutNode, path: Path, dir: Dir, where: 'before' | 'after', added: LayoutNode): LayoutNode {
  const target = nodeAt(root, path)!
  const parentPath = path.slice(0, -1)
  const parent = path.length ? splitOf(nodeAt(root, parentPath)) : undefined
  if (parent && dirOf(parent) === dir) {
    const i = path[path.length - 1]
    const sizes = normalizeSizes(parent.sizes, parent.children.length)
    const half = round(sizes[i] / 2)
    const at = where === 'after' ? i + 1 : i
    const children = [...parent.children]
    children.splice(at, 0, added)
    const nsizes = [...sizes]
    nsizes[i] = half
    nsizes.splice(at, 0, half)
    return replaceAt(root, parentPath, withSplit({ ...parent, children, sizes: normalizeSizes(nsizes, children.length) }))
  }
  const pair = where === 'after' ? [target, added] : [added, target]
  return replaceAt(root, path, mkSplit(dir, [50, 50], pair))
}

/**
 * Removes the Pane `id` (never the Primary Pane). Its share goes to its siblings, and a split left
 * with one child is replaced by that child (merged into the parent when it runs the same way).
 */
export function remove(root: LayoutNode, id: string): LayoutNode {
  const pane = findPane(root, id)
  if (!pane || pane.view === 'primary') return root
  return detach(root, id)
}

function detach(root: LayoutNode, id: string): LayoutNode {
  const path = pathOf(root, id)
  if (!path || !path.length) return root
  const parentPath = path.slice(0, -1)
  const parent = splitOf(nodeAt(root, parentPath))!
  const i = path[path.length - 1]
  const children = parent.children.filter((_, j) => j !== i)
  const sizes = normalizeSizes(normalizeSizes(parent.sizes, parent.children.length).filter((_, j) => j !== i), children.length)
  if (children.length === 1) {
    return collapse(replaceAt(root, parentPath, children[0]), parentPath)
  }
  return replaceAt(root, parentPath, withSplit({ ...parent, children, sizes }))
}

/** After a split at `path` was replaced by its only child: merge a same-direction split into its parent. */
function collapse(root: LayoutNode, path: Path): LayoutNode {
  const node = nodeAt(root, path)
  const inner = splitOf(node)
  if (!inner || !path.length) return root
  const parentPath = path.slice(0, -1)
  const parent = splitOf(nodeAt(root, parentPath))
  if (!parent || dirOf(parent) !== dirOf(inner)) return root
  const i = path[path.length - 1]
  const psizes = normalizeSizes(parent.sizes, parent.children.length)
  const isizes = normalizeSizes(inner.sizes, inner.children.length)
  const children = [...parent.children.slice(0, i), ...inner.children, ...parent.children.slice(i + 1)]
  const sizes = [...psizes.slice(0, i), ...isizes.map((s) => (s * psizes[i]) / 100), ...psizes.slice(i + 1)]
  return replaceAt(root, parentPath, withSplit({ ...parent, children, sizes: normalizeSizes(sizes, children.length) }))
}

/** Moves the Pane `id` next to `targetId`, on the given edge. */
export function move(root: LayoutNode, id: string, targetId: string, edge: Edge): LayoutNode {
  if (id === targetId) return root
  const node = nodeAt(root, pathOf(root, id) ?? [])
  if (!node || !paneOf(node) || !findPane(root, targetId)) return root
  const without = detach(root, id)
  const tpath = pathOf(without, targetId)
  if (!tpath) return root
  const dir: Dir = edge === 'left' || edge === 'right' ? 'row' : 'column'
  return insertNear(without, tpath, dir, edge === 'left' || edge === 'top' ? 'before' : 'after', node)
}

/** Swaps two Panes' places. */
export function swap(root: LayoutNode, a: string, b: string): LayoutNode {
  const pa = pathOf(root, a)
  const pb = pathOf(root, b)
  if (!pa || !pb || a === b) return root
  const na = nodeAt(root, pa)!
  const nb = nodeAt(root, pb)!
  return replaceAt(replaceAt(root, pa, nb), pb, na)
}

/** Moves the boundary between children `index` and `index + 1` of the split at `splitPath` by `delta` percent. */
export function resize(root: LayoutNode, splitPath: Path, index: number, delta: number): LayoutNode {
  const s = splitOf(nodeAt(root, splitPath))
  if (!s || index < 0 || index + 1 >= s.children.length) return root
  const sizes = normalizeSizes(s.sizes, s.children.length)
  const pair = sizes[index] + sizes[index + 1]
  const a = Math.min(pair - MIN_SIZE, Math.max(MIN_SIZE, sizes[index] + delta))
  sizes[index] = round(a)
  sizes[index + 1] = round(pair - a)
  return replaceAt(root, splitPath, withSplit({ ...s, sizes }))
}

/** Replaces a split's sizes (splitter drag). */
export function setSizes(root: LayoutNode, splitPath: Path, sizes: number[]): LayoutNode {
  const s = splitOf(nodeAt(root, splitPath))
  if (!s) return root
  return replaceAt(root, splitPath, withSplit({ ...s, sizes: normalizeSizes(sizes, s.children.length) }))
}

/**
 * Alt+arrows: moves the nearest divider of the Pane in that direction's axis. Right/Down move it
 * right/down (the Pane's far edge when it has one, else its near edge).
 */
export function resizePane(root: LayoutNode, id: string, arrow: Arrow, step = 5): LayoutNode {
  const path = pathOf(root, id)
  if (!path) return root
  const want: Dir = arrow === 'left' || arrow === 'right' ? 'row' : 'column'
  const delta = arrow === 'right' || arrow === 'down' ? step : -step
  for (let d = path.length - 1; d >= 0; d--) {
    const sp = path.slice(0, d)
    const s = splitOf(nodeAt(root, sp))
    if (!s || dirOf(s) !== want) continue
    const i = path[d]
    if (i + 1 < s.children.length) return resize(root, sp, i, delta)
    if (i > 0) return resize(root, sp, i - 1, delta)
  }
  return root
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** Pane rectangles in a unit square. */
export function rects(root: LayoutNode): Map<string, Rect> {
  const out = new Map<string, Rect>()
  const walk = (n: LayoutNode, r: Rect) => {
    const p = paneOf(n)
    if (p) {
      out.set(p.id, r)
      return
    }
    const s = splitOf(n)
    if (!s) return
    const sizes = normalizeSizes(s.sizes, s.children.length)
    let off = 0
    s.children.forEach((c, i) => {
      const f = sizes[i] / 100
      walk(c, dirOf(s) === 'row' ? { x: r.x + off * r.w, y: r.y, w: f * r.w, h: r.h } : { x: r.x, y: r.y + off * r.h, w: r.w, h: f * r.h })
      off += f
    })
  }
  walk(root, { x: 0, y: 0, w: 1, h: 1 })
  return out
}

/** The Pane next to `id` in a direction (geometric: overlapping on the other axis, nearest first). */
export function neighbour(root: LayoutNode, id: string, arrow: Arrow): string | undefined {
  const all = rects(root)
  const me = all.get(id)
  if (!me) return undefined
  const eps = 1e-6
  let best: { id: string; dist: number; overlap: number } | undefined
  for (const [oid, r] of all) {
    if (oid === id) continue
    let dist: number
    let overlap: number
    if (arrow === 'left' || arrow === 'right') {
      dist = arrow === 'right' ? r.x - (me.x + me.w) : me.x - (r.x + r.w)
      overlap = Math.min(me.y + me.h, r.y + r.h) - Math.max(me.y, r.y)
    } else {
      dist = arrow === 'down' ? r.y - (me.y + me.h) : me.y - (r.y + r.h)
      overlap = Math.min(me.x + me.w, r.x + r.w) - Math.max(me.x, r.x)
    }
    if (dist < -eps || overlap <= eps) continue
    if (!best || dist < best.dist - eps || (Math.abs(dist - best.dist) <= eps && overlap > best.overlap)) best = { id: oid, dist, overlap }
  }
  return best?.id
}

/** Shift+arrows: swaps the Pane with its neighbour in that direction. */
export function moveToNeighbour(root: LayoutNode, id: string, arrow: Arrow): LayoutNode {
  const other = neighbour(root, id, arrow)
  return other ? swap(root, id, other) : root
}

/** Patches one Pane. */
export function updatePane(root: LayoutNode, id: string, patch: Partial<Omit<LayoutPane, '$typeName'>>): LayoutNode {
  const path = pathOf(root, id)
  const p = paneOf(nodeAt(root, path ?? []))
  if (!path || !p) return root
  return replaceAt(root, path, withPane({ ...p, ...patch }))
}

/** Sets the Pane View (and Relation). Table-only settings are cleared when leaving a table view. */
export function setView(root: LayoutNode, id: string, view: ViewName, relation = ''): LayoutNode {
  const p = findPane(root, id)
  if (!p) return root
  const keepTable = isTableView(view) && view === p.view && (view !== 'relation' || relation === p.relation)
  return updatePane(root, id, {
    view,
    relation: view === 'relation' ? relation : '',
    title: '',
    ...(keepTable ? {} : { columns: [], sort: undefined, filter: '' }),
  })
}

/** Sets the source ("" = the default rule). */
export function setSource(root: LayoutNode, id: string, source: string): LayoutNode {
  return updatePane(root, id, { source })
}

export function setColumns(root: LayoutNode, id: string, columns: string[]): LayoutNode {
  return updatePane(root, id, { columns })
}

export function setSort(root: LayoutNode, id: string, sort: { column: string; desc: boolean } | undefined): LayoutNode {
  return updatePane(root, id, { sort: sort ? create(LayoutSortSchema, sort) : undefined })
}

export function setFilter(root: LayoutNode, id: string, filter: string): LayoutNode {
  return updatePane(root, id, { filter })
}

// ---------- validation (mirror of internal/config, technical-specs §5.1) ----------

export interface LayoutIssue {
  /** The Pane the issue is about, when there is one. */
  paneId?: string
  /** Readable path: `pane "logs"` or `split at root.1`. */
  where: string
  message: string
}

export interface ValidateOptions {
  /** Known Relation names; when given, `relation` views must use one of them. */
  relations?: ReadonlySet<string>
}

function pathText(path: Path) {
  return ['root', ...path].join('.')
}

/** Validates a preset's tree. Empty list = valid. */
export function validate(root: LayoutNode | undefined, opts: ValidateOptions = {}): LayoutIssue[] {
  const issues: LayoutIssue[] = []
  if (!root || !root.node.case) return [{ where: 'root', message: 'empty layout' }]
  const panes: Array<{ p: LayoutPane; path: Path }> = []
  const walk = (n: LayoutNode, path: Path) => {
    const p = paneOf(n)
    if (p) {
      panes.push({ p, path })
      return
    }
    const s = splitOf(n)
    if (!s) {
      issues.push({ where: `node at ${pathText(path)}`, message: 'is neither a split nor a pane' })
      return
    }
    const where = `split at ${pathText(path)}`
    if (s.direction !== SplitDirection.ROW && s.direction !== SplitDirection.COLUMN) issues.push({ where, message: 'needs a direction, row or column' })
    if (s.children.length < 2) issues.push({ where, message: `needs at least 2 children, has ${s.children.length}` })
    if (s.sizes.length !== s.children.length) issues.push({ where, message: `has ${s.sizes.length} sizes for ${s.children.length} children` })
    else if (s.sizes.some((x) => !(x > 0))) issues.push({ where, message: 'sizes must be greater than 0' })
    s.children.forEach((c, i) => walk(c, [...path, i]))
  }
  walk(root, [])

  const primaries = panes.filter(({ p }) => p.view === 'primary')
  if (primaries.length === 0) issues.push({ where: 'layout', message: 'needs exactly one primary pane, has none' })
  else if (primaries.length > 1) issues.push({ where: 'layout', message: `needs exactly one primary pane, has ${primaries.length} (${primaries.map(({ p }) => `"${p.id}"`).join(', ')})` })
  if (panes.length > MAX_PANES) issues.push({ where: 'layout', message: `has ${panes.length} panes, at most ${MAX_PANES} allowed` })

  const ids = new Map<string, number>()
  for (const { p } of panes) if (p.id) ids.set(p.id, (ids.get(p.id) ?? 0) + 1)
  for (const { p, path } of panes) {
    const where = p.id ? `pane "${p.id}"` : `pane at ${pathText(path)}`
    const add = (message: string) => issues.push({ paneId: p.id || undefined, where, message })
    if (!p.id) add('has no id')
    if (!(VIEWS as readonly string[]).includes(p.view)) add(p.view ? `unknown view "${p.view}"` : 'has no view')
    if (p.view === 'relation') {
      if (!p.relation) add('relation view needs a relation')
      else if (opts.relations && !opts.relations.has(p.relation)) add(`unknown relation "${p.relation}"`)
    }
    if (p.source && p.view === 'primary') add("the primary pane can't have a source")
    else if (p.source) {
      if (p.source === p.id) add('cannot be its own source')
      else if (!ids.has(p.source)) add(`unknown source "${p.source}"`)
    }
  }
  for (const [id, n] of ids) if (n > 1) issues.push({ paneId: id, where: `pane "${id}"`, message: `id is used by ${n} panes` })

  // Cycles, through default sources too.
  const reported = new Set<string>()
  for (const { p } of panes) {
    const seen: string[] = [p.id]
    let cur = effectiveSource(root, p.id)
    while (cur && !seen.includes(cur)) {
      seen.push(cur)
      cur = effectiveSource(root, cur)
    }
    if (cur === p.id && seen.length > 1) {
      const key = [...seen].sort().join(',')
      if (reported.has(key)) continue
      reported.add(key)
      issues.push({ paneId: p.id, where: `pane "${p.id}"`, message: `sources form a cycle (${[...seen, p.id].join(' → ')})` })
    }
  }
  return issues
}

export function validatePresetName(name: string): string | undefined {
  if (!PRESET_NAME_RE.test(name)) return `invalid preset name "${name}": use 1–32 of a-z, 0-9 and -`
  return undefined
}

export function issueText(i: LayoutIssue): string {
  return `${i.where}: ${i.message}`
}

// ---------- JSON (ui_state drafts) ----------

export function treeToJson(n: LayoutNode): JsonValue {
  return toJson(LayoutNodeSchema, n)
}

export function treeFromJson(v: unknown): LayoutNode | undefined {
  try {
    const n = fromJson(LayoutNodeSchema, v as JsonValue)
    return n.node.case ? n : undefined
  } catch {
    return undefined
  }
}
