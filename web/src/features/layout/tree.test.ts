import { describe, expect, it } from 'vitest'
import {
  drivesNext,
  effectiveSource,
  equalTrees,
  findPane,
  issueText,
  leaves,
  mkPane,
  mkSplit,
  move,
  moveToNeighbour,
  neighbour,
  newPaneId,
  normalizeSizes,
  paneOf,
  pathOf,
  remove,
  resize,
  resizePane,
  setColumns,
  setSizes,
  setSource,
  setView,
  sourceChain,
  split,
  splitOf,
  swap,
  treeFromJson,
  treeToJson,
  validate,
  validatePresetName,
  type Dir,
} from './tree'
import type { LayoutNode } from '@/gen/ketui/v1/services_pb'

const P = (id = 'main') => mkPane({ id, view: 'primary' })
const R = (id: string, relation = id, source = '') => mkPane({ id, view: 'relation', relation, source })
const V = (id: string, view: string, source = '') => mkPane({ id, view, source })
const S = (dir: Dir, sizes: number[], ...children: LayoutNode[]) => mkSplit(dir, sizes, children)

/** Compact text form: `row[60,40](main,column[55,45](pods,events))`. */
function show(n: LayoutNode | undefined): string {
  const p = paneOf(n)
  if (p) return p.id
  const s = splitOf(n)
  if (!s) return '?'
  return `${s.direction === 1 ? 'row' : 'column'}[${s.sizes.map((x) => Math.round(x * 10) / 10).join(',')}](${s.children.map(show).join(',')})`
}

const overview = () => S('row', [60, 40], P(), S('column', [55, 45], R('pods'), R('events')))
const podDebug = () => S('row', [45, 55], P(), S('column', [25, 50, 25], V('containers', 'containers'), V('logs', 'logs'), R('events')))

describe('queries', () => {
  it('lists leaves depth-first and finds paths', () => {
    const t = overview()
    expect(leaves(t).map((p) => p.id)).toEqual(['main', 'pods', 'events'])
    expect(pathOf(t, 'events')).toEqual([1, 1])
    expect(pathOf(t, 'nope')).toBeUndefined()
    expect(findPane(t, 'pods')?.relation).toBe('pods')
  })

  it('normalises sizes', () => {
    expect(normalizeSizes([3, 1], 2)).toEqual([75, 25])
    expect(normalizeSizes([1], 2)).toEqual([50, 50])
    expect(normalizeSizes([0, 1], 2)).toEqual([50, 50])
  })
})

describe('effectiveSource', () => {
  it('follows the nearest earlier table Pane, the first Linked Pane the Primary Pane', () => {
    const t = overview()
    expect(effectiveSource(t, 'main')).toBeUndefined()
    expect(effectiveSource(t, 'pods')).toBe('main')
    expect(effectiveSource(t, 'events')).toBe('pods')
  })

  it('skips non-table Panes and uses containers as a table', () => {
    const t = podDebug()
    expect(effectiveSource(t, 'containers')).toBe('main')
    expect(effectiveSource(t, 'logs')).toBe('containers')
    expect(effectiveSource(t, 'events')).toBe('containers')
    const t2 = S('row', [50, 50], P(), S('column', [50, 50], V('yaml', 'yaml'), V('logs', 'logs')))
    expect(effectiveSource(t2, 'logs')).toBe('main')
  })

  it('uses an explicit source, and the Primary Pane when nothing precedes', () => {
    const t = S('row', [30, 70], V('logs', 'logs'), S('column', [50, 50], P(), R('events', 'events', 'main')))
    expect(effectiveSource(t, 'logs')).toBe('main')
    expect(effectiveSource(t, 'events')).toBe('main')
    expect(effectiveSource(setSource(overview(), 'events', 'main'), 'events')).toBe('main')
    expect(effectiveSource(t, 'unknown')).toBeUndefined()
  })

  it('derives drives_next and the source chain', () => {
    const t = overview()
    expect(drivesNext(t, 'main')).toBe(true)
    expect(drivesNext(t, 'pods')).toBe(true)
    expect(drivesNext(t, 'events')).toBe(false)
    expect(sourceChain(t, 'events')).toEqual(['pods', 'main'])
    // A cycle stops instead of looping.
    const cyc = S('row', [34, 33, 33], P(), R('a', 'pods', 'b'), R('b', 'pods', 'a'))
    expect(sourceChain(cyc, 'a')).toEqual(['b'])
  })
})

describe('split', () => {
  it('wraps a Pane in a new split when the direction differs', () => {
    const t = split(overview(), 'main', 'column', V('logs', 'logs'))
    expect(show(t)).toBe('row[60,40](column[50,50](main,logs),column[55,45](pods,events))')
  })

  it('joins the parent split when the direction matches, halving the share', () => {
    const t = split(overview(), 'pods', 'column', V('logs', 'logs'))
    expect(show(t)).toBe('row[60,40](main,column[27.5,27.5,45](pods,logs,events))')
    const r = split(overview(), 'main', 'row', V('yaml', 'yaml'))
    expect(show(r)).toBe('row[30,30,40](main,yaml,column[55,45](pods,events))')
  })

  it('splits a single-Pane root', () => {
    expect(show(split(P(), 'main', 'row', R('pods')))).toBe('row[50,50](main,pods)')
  })

  it('leaves the input untouched', () => {
    const t = overview()
    const before = show(t)
    split(t, 'pods', 'row', V('x', 'yaml'))
    expect(show(t)).toBe(before)
  })
})

describe('remove', () => {
  it('gives the share to the siblings and collapses one-child splits', () => {
    expect(show(remove(overview(), 'events'))).toBe('row[60,40](main,pods)')
    const t = remove(podDebug(), 'logs')
    expect(show(t)).toBe('row[45,55](main,column[50,50](containers,events))')
  })

  it('never removes the Primary Pane', () => {
    const t = overview()
    expect(remove(t, 'main')).toBe(t)
    expect(remove(t, 'nope')).toBe(t)
  })

  it('merges a collapsed split into a parent running the same way', () => {
    const t = S('row', [50, 50], P(), S('column', [50, 50], R('pods'), S('row', [50, 50], R('events'), V('logs', 'logs'))))
    // Removing pods leaves column(row(events, logs)) → row(main, events, logs).
    expect(show(remove(t, 'pods'))).toBe('row[50,25,25](main,events,logs)')
  })
})

describe('move / swap', () => {
  it('moves a Pane onto another Pane\'s edge', () => {
    expect(show(move(overview(), 'events', 'main', 'bottom'))).toBe('row[60,40](column[50,50](main,events),pods)')
    expect(show(move(overview(), 'events', 'main', 'left'))).toBe('row[30,30,40](events,main,pods)')
    expect(show(move(overview(), 'pods', 'events', 'bottom'))).toBe('row[60,40](main,column[50,50](events,pods))')
  })

  it('ignores moving onto itself or unknown Panes', () => {
    const t = overview()
    expect(move(t, 'pods', 'pods', 'left')).toBe(t)
    expect(move(t, 'pods', 'nope', 'left')).toBe(t)
  })

  it('swaps two Panes', () => {
    expect(show(swap(overview(), 'main', 'events'))).toBe('row[60,40](events,column[55,45](pods,main))')
  })
})

describe('geometry', () => {
  it('finds neighbours by direction', () => {
    const t = overview()
    expect(neighbour(t, 'main', 'right')).toBe('pods') // larger overlap wins on a tie
    expect(neighbour(t, 'events', 'left')).toBe('main')
    expect(neighbour(t, 'pods', 'down')).toBe('events')
    expect(neighbour(t, 'pods', 'up')).toBeUndefined()
    expect(neighbour(t, 'main', 'left')).toBeUndefined()
  })

  it('moves to the neighbouring slot (Shift+arrows)', () => {
    expect(show(moveToNeighbour(overview(), 'events', 'up'))).toBe('row[60,40](main,column[55,45](events,pods))')
    const t = overview()
    expect(moveToNeighbour(t, 'main', 'left')).toBe(t)
  })
})

describe('resize', () => {
  it('moves a boundary, clamped to the minimum size', () => {
    expect(show(resize(overview(), [], 0, 10))).toBe('row[70,30](main,column[55,45](pods,events))')
    expect(show(resize(overview(), [], 0, 90))).toBe('row[92,8](main,column[55,45](pods,events))')
    expect(show(resize(overview(), [1], 0, -50))).toBe('row[60,40](main,column[8,92](pods,events))')
  })

  it('resizes the focused Pane with Alt+arrows along the right axis', () => {
    expect(show(resizePane(overview(), 'main', 'right'))).toBe('row[65,35](main,column[55,45](pods,events))')
    // events is the last child of the column: Down moves its top edge down.
    expect(show(resizePane(overview(), 'events', 'down'))).toBe('row[60,40](main,column[60,40](pods,events))')
    expect(show(resizePane(overview(), 'events', 'left'))).toBe('row[55,45](main,column[55,45](pods,events))')
    // No column ancestor for main: unchanged.
    const t = overview()
    expect(resizePane(t, 'main', 'up')).toBe(t)
  })

  it('sets sizes from a splitter drag', () => {
    expect(show(setSizes(overview(), [1], [1, 3]))).toBe('row[60,40](main,column[25,75](pods,events))')
  })
})

describe('setView / columns / ids', () => {
  it('sets the view and clears table settings when leaving a table view', () => {
    let t = setColumns(overview(), 'pods', ['name', 'status'])
    expect(findPane(t, 'pods')?.columns).toEqual(['name', 'status'])
    t = setView(t, 'pods', 'logs')
    const p = findPane(t, 'pods')!
    expect([p.view, p.relation, p.columns]).toEqual(['logs', '', []])
    t = setView(t, 'pods', 'relation', 'owned')
    expect(findPane(t, 'pods')?.relation).toBe('owned')
  })

  it('keeps columns when the relation stays the same', () => {
    const t = setView(setColumns(overview(), 'pods', ['name']), 'pods', 'relation', 'pods')
    expect(findPane(t, 'pods')?.columns).toEqual(['name'])
  })

  it('generates unique ids', () => {
    const t = overview()
    expect(newPaneId(t, 'logs')).toBe('logs')
    expect(newPaneId(t, 'pods')).toBe('pods-2')
    expect(newPaneId(split(t, 'pods', 'row', R('pods-2', 'pods')), 'pods')).toBe('pods-3')
    expect(newPaneId(t, 'My View!')).toBe('my-view')
  })

  it('compares and round-trips through JSON', () => {
    const t = podDebug()
    expect(equalTrees(t, podDebug())).toBe(true)
    expect(equalTrees(t, overview())).toBe(false)
    expect(equalTrees(treeFromJson(JSON.parse(JSON.stringify(treeToJson(t)))), t)).toBe(true)
    expect(treeFromJson('garbage')).toBeUndefined()
    expect(treeFromJson({})).toBeUndefined()
  })
})

describe('validate', () => {
  const rels = new Set(['pods', 'events', 'owned', 'pv'])
  const msgs = (t: LayoutNode | undefined) => validate(t, { relations: rels }).map(issueText)

  it('accepts the built-in shapes', () => {
    expect(msgs(overview())).toEqual([])
    expect(msgs(podDebug())).toEqual([])
    expect(msgs(P())).toEqual([])
  })

  it('needs exactly one primary pane', () => {
    expect(msgs(S('row', [50, 50], R('pods'), R('events')))).toEqual(['layout: needs exactly one primary pane, has none'])
    expect(msgs(S('row', [50, 50], P('a'), P('b')))).toEqual(['layout: needs exactly one primary pane, has 2 ("a", "b")'])
  })

  it('checks ids', () => {
    expect(msgs(S('row', [50, 50], P(), mkPane({ view: 'yaml' })))).toEqual(['pane at root.1: has no id'])
    expect(msgs(S('row', [50, 50], P(), R('main', 'pods')))).toContain('pane "main": id is used by 2 panes')
  })

  it('checks views and relations', () => {
    expect(msgs(S('row', [50, 50], P(), V('x', 'terminal')))).toEqual(['pane "x": unknown view "terminal"'])
    expect(msgs(S('row', [50, 50], P(), mkPane({ id: 'x', view: 'relation' })))).toEqual(['pane "x": relation view needs a relation'])
    expect(msgs(S('row', [50, 50], P(), R('x', 'nope')))).toEqual(['pane "x": unknown relation "nope"'])
    // Without a relation list, any relation name is accepted.
    expect(validate(S('row', [50, 50], P(), R('x', 'nope')))).toEqual([])
  })

  it('checks sources: exists, not itself, no cycle', () => {
    expect(msgs(S('row', [50, 50], P(), V('logs', 'logs', 'pod')))).toEqual(['pane "logs": unknown source "pod"'])
    expect(msgs(S('row', [50, 50], P(), V('logs', 'logs', 'logs')))).toEqual(['pane "logs": cannot be its own source'])
    expect(msgs(S('row', [50, 50], mkPane({ id: 'main', view: 'primary', source: 'pods' }), R('pods')))).toEqual(['pane "main": the primary pane can\'t have a source'])
    expect(msgs(S('row', [34, 33, 33], P(), R('a', 'pods', 'b'), R('b', 'pods', 'a')))).toEqual(['pane "a": sources form a cycle (a → b → a)'])
  })

  it('checks splits', () => {
    expect(msgs(S('row', [100], P()))).toEqual(['split at root: needs at least 2 children, has 1'])
    expect(msgs(S('row', [50], P(), R('pods')))).toEqual(['split at root: has 1 sizes for 2 children'])
    expect(msgs(S('row', [50, 0], P(), R('pods')))).toEqual(['split at root: sizes must be greater than 0'])
    expect(msgs(S('row', [50, 50], P(), S('column', [50, -1], R('pods'), R('events'))))).toEqual(['split at root.1: sizes must be greater than 0'])
  })

  it('allows at most 8 panes', () => {
    const many = S('row', Array(9).fill(1), P(), ...Array.from({ length: 8 }, (_, i) => V(`y${i}`, 'yaml')))
    expect(msgs(many)).toEqual(['layout: has 9 panes, at most 8 allowed'])
  })

  it('rejects an empty tree', () => {
    expect(msgs(undefined)).toEqual(['root: empty layout'])
  })

  it('checks preset names', () => {
    expect(validatePresetName('debug-2')).toBeUndefined()
    expect(validatePresetName('Debug')).toMatch(/invalid preset name/)
    expect(validatePresetName('')).toMatch(/invalid preset name/)
    expect(validatePresetName('a'.repeat(33))).toMatch(/invalid preset name/)
  })
})
