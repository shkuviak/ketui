import { describe, expect, it } from 'vitest'
import { nearestInDirection, type Box } from './nav'
import { layoutGraph, layoutKey } from './layout'

const box = (id: string, x: number, y: number): Box => ({ id, x, y, w: 100, h: 40 })

describe('nearestInDirection', () => {
  const boxes = [box('a', 0, 100), box('b', 300, 100), box('c', 300, 0), box('d', 600, 100), box('e', 0, 300)]
  it('prefers in-line neighbours', () => {
    expect(nearestInDirection(boxes, 'a', 'right')).toBe('b')
    expect(nearestInDirection(boxes, 'b', 'right')).toBe('d')
    expect(nearestInDirection(boxes, 'b', 'up')).toBe('c')
    expect(nearestInDirection(boxes, 'a', 'down')).toBe('e')
  })
  it('returns undefined at the edge', () => {
    expect(nearestInDirection(boxes, 'a', 'left')).toBeUndefined()
    expect(nearestInDirection(boxes, 'd', 'right')).toBeUndefined()
  })
})

describe('layoutGraph', () => {
  it('lays out left to right', async () => {
    const input = { nodes: ['deploy', 'rs', 'pod'], edges: [{ id: 'e1', from: 'deploy', to: 'rs' }, { id: 'e2', from: 'rs', to: 'pod' }] }
    const pos = await layoutGraph(input)
    expect(pos.get('deploy')!.x).toBeLessThan(pos.get('rs')!.x)
    expect(pos.get('rs')!.x).toBeLessThan(pos.get('pod')!.x)
    expect(layoutKey(input)).toBe(layoutKey({ nodes: ['pod', 'rs', 'deploy'], edges: [...input.edges].reverse() }))
  })
})
