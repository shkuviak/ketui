import { describe, expect, it } from 'vitest'
import { nearestInDirection, type Box } from './nav'
import { layoutGraph, layoutKey, nodeWidth, NODE_H, NODE_MAX_W, NODE_MIN_W } from './layout'
import { roundedPath } from './path'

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
  const input = {
    nodes: ['deploy', 'rs', 'pod', 'cm'],
    edges: [
      { id: 'e1', from: 'deploy', to: 'rs' },
      { id: 'e2', from: 'rs', to: 'pod' },
      { id: 'e3', from: 'deploy', to: 'cm' },
      { id: 'e4', from: 'pod', to: 'cm' },
    ],
    width: 240,
  }
  it('lays out left to right', async () => {
    const { pos } = await layoutGraph(input)
    expect(pos.get('deploy')!.x).toBeLessThan(pos.get('rs')!.x)
    expect(pos.get('rs')!.x).toBeLessThan(pos.get('pod')!.x)
    expect(layoutKey(input)).toBe(layoutKey({ ...input, nodes: ['pod', 'cm', 'rs', 'deploy'], edges: [...input.edges].reverse() }))
  })
  it('returns orthogonal routes that avoid node boxes', async () => {
    const { pos, routes } = await layoutGraph(input)
    expect(routes.size).toBe(4)
    for (const pts of routes.values()) {
      for (let i = 1; i < pts.length; i++) {
        const [a, b] = [pts[i - 1], pts[i]]
        expect(a.x === b.x || a.y === b.y).toBe(true)
        // Segment midpoints never sit strictly inside a node box.
        const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
        for (const p of pos.values()) {
          const inside = m.x > p.x + 1 && m.x < p.x + input.width - 1 && m.y > p.y + 1 && m.y < p.y + NODE_H - 1
          expect(inside).toBe(false)
        }
      }
    }
  })
})

describe('nodeWidth', () => {
  it('fits typical names within bounds', () => {
    expect(nodeWidth(['api'])).toBe(NODE_MIN_W)
    expect(nodeWidth(['worker-xn27lzdfsx-nzt49'])).toBeGreaterThanOrEqual(NODE_MIN_W)
    expect(nodeWidth(['x'.repeat(200)])).toBe(NODE_MAX_W)
  })
})

describe('roundedPath', () => {
  it('rounds the corners of an orthogonal route', () => {
    expect(roundedPath([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }])).toBe('M 0 0 L 14 0 Q 20 0 20 6 L 20 20')
  })
})
