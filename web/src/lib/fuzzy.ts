/**
 * Small, fast fuzzy matcher tuned for resource names (dash/dot separated).
 * Returns a score (higher is better) or -1 when `query` doesn't match.
 * Consecutive characters and matches at word boundaries score higher; a
 * prefix or exact match scores highest.
 */
export function fuzzyScore(query: string, target: string): number {
  if (!query) return 0
  const q = query.toLowerCase()
  const t = target.toLowerCase()
  if (t === q) return 1000
  const idx = t.indexOf(q)
  if (idx === 0) return 900 - t.length * 0.1
  if (idx > 0) {
    return (isBoundary(t, idx) ? 800 : 600) - idx - t.length * 0.1
  }
  let score = 0
  let ti = 0
  let run = 0
  for (let qi = 0; qi < q.length; qi++) {
    const c = q[qi]
    let found = -1
    while (ti < t.length) {
      if (t[ti] === c) {
        found = ti
        break
      }
      ti++
    }
    if (found < 0) return -1
    if (qi > 0 && found > 0 && t[found - 1] === q[qi - 1] && run > 0) {
      run++
      score += 8 + run
    } else {
      run = 1
      score += isBoundary(t, found) ? 10 : 2
    }
    ti = found + 1
  }
  return score - t.length * 0.2
}

function isBoundary(t: string, i: number) {
  if (i === 0) return true
  const p = t[i - 1]
  return p === '-' || p === '.' || p === '_' || p === '/' || p === ' ' || p === ':'
}

/** Returns indices of matched characters, for highlighting. */
export function fuzzyIndices(query: string, target: string): number[] {
  if (!query) return []
  const q = query.toLowerCase()
  const t = target.toLowerCase()
  const idx = t.indexOf(q)
  if (idx >= 0) return Array.from({ length: q.length }, (_, i) => idx + i)
  const out: number[] = []
  let ti = 0
  for (const c of q) {
    while (ti < t.length && t[ti] !== c) ti++
    if (ti >= t.length) return []
    out.push(ti++)
  }
  return out
}
