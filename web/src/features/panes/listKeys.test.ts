import { describe, expect, it } from 'vitest'
import { rowAt } from './listKeys'

describe('rowAt', () => {
  const rows = ['a', 'b', 'c']
  it.each([
    [0, 1, 'b'],
    [2, 1, 'c'], // stays on the last row
    [1, -10, 'a'],
    [-1, 1, 'a'], // without a cursor, down starts at the top and up at the bottom
    [-1, -1, 'c'],
  ])('from %i by %i', (cursor, delta, want) => expect(rowAt(rows, cursor, delta)).toBe(want))
  it('has no row in an empty list', () => expect(rowAt([], -1, 1)).toBeUndefined())
})
