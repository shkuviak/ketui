import { describe, expect, it } from 'vitest'
import { emptySelection, selectionReduce, type SelectionAction, type SelectionState } from './selection'

const run = (actions: SelectionAction[], s: SelectionState = emptySelection('pods')) => actions.reduce(selectionReduce, s)
const ids = (s: SelectionState) => [...s.marked].sort()
const rows = ['a', 'b', 'c', 'd', 'e']

describe('selectionReduce', () => {
  it('toggles rows on and off', () => {
    const s = run([{ type: 'toggle', id: 'a' }, { type: 'toggle', id: 'c' }, { type: 'toggle', id: 'a' }])
    expect(ids(s)).toEqual(['c'])
  })

  it('extends a range from the cursor and can shrink it again', () => {
    let s = run([{ type: 'extend', rows, from: 'b', to: 'c' }])
    expect(ids(s)).toEqual(['b', 'c'])
    s = run([{ type: 'extend', rows, from: 'c', to: 'd' }], s)
    expect(ids(s)).toEqual(['b', 'c', 'd'])
    // Back up past the anchor: the range flips direction.
    s = run([{ type: 'extend', rows, from: 'd', to: 'a' }], s)
    expect(ids(s)).toEqual(['a', 'b'])
  })

  it('keeps earlier toggled rows when a range starts after them', () => {
    const s = run([
      { type: 'toggle', id: 'e' },
      { type: 'extend', rows, from: 'a', to: 'b' },
    ])
    // The anchor is the last toggled row (e), so the range is e..b.
    expect(ids(s)).toEqual(['b', 'c', 'd', 'e'])
    const t = run([{ type: 'clear' }, { type: 'toggle', id: 'a' }, { type: 'toggle', id: 'a' }, { type: 'extend', rows: ['x', 'y'], from: 'x', to: 'y' }])
    // An anchor outside the rows restarts the range at the cursor.
    expect(ids(t)).toEqual(['x', 'y'])
  })

  it('selects all filtered rows', () => {
    const s = run([{ type: 'toggle', id: 'zzz' }, { type: 'all', rows: ['b', 'd'] }])
    expect(ids(s)).toEqual(['b', 'd'])
  })

  it('survives live updates and drops deleted rows', () => {
    const s = run([{ type: 'all', rows }])
    const same = selectionReduce(s, { type: 'prune', exists: () => true })
    expect(same).toBe(s)
    const pruned = selectionReduce(s, { type: 'prune', exists: (id) => id !== 'c' })
    expect(ids(pruned)).toEqual(['a', 'b', 'd', 'e'])
  })

  it('clears when the pane content changes, not when it stays', () => {
    const s = run([{ type: 'all', rows }])
    expect(selectionReduce(s, { type: 'content', content: 'pods' })).toBe(s)
    const other = selectionReduce(s, { type: 'content', content: 'deployments' })
    expect(other.marked.size).toBe(0)
    expect(other.content).toBe('deployments')
  })

  it('clear empties the selection', () => {
    const s = run([{ type: 'all', rows }, { type: 'clear' }])
    expect(s.marked.size).toBe(0)
  })
})
