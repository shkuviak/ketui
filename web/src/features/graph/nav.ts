export interface Box {
  id: string
  x: number
  y: number
  w: number
  h: number
}

export type Dir = 'left' | 'right' | 'up' | 'down'

/**
 * Nearest box from `fromId` in direction `dir` (arrow-key navigation in the
 * Graph Pane). Distance along the axis counts once, the off-axis offset twice,
 * so the cursor prefers boxes roughly in line. Returns undefined at the edge.
 */
export function nearestInDirection(boxes: Box[], fromId: string, dir: Dir): string | undefined {
  const from = boxes.find((b) => b.id === fromId)
  if (!from) return boxes[0]?.id
  const cx = from.x + from.w / 2
  const cy = from.y + from.h / 2
  let best: string | undefined
  let bestScore = Infinity
  for (const b of boxes) {
    if (b.id === fromId) continue
    const dx = b.x + b.w / 2 - cx
    const dy = b.y + b.h / 2 - cy
    let along: number
    let off: number
    switch (dir) {
      case 'right':
        along = dx
        off = dy
        break
      case 'left':
        along = -dx
        off = dy
        break
      case 'down':
        along = dy
        off = dx
        break
      case 'up':
        along = -dy
        off = dx
        break
    }
    if (along <= 1) continue
    const score = along + 2 * Math.abs(off)
    if (score < bestScore) {
      bestScore = score
      best = b.id
    }
  }
  return best
}
