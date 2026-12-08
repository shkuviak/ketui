/** Stable, theme-friendly colour for a pod/container prefix. */
export function sourceColor(name: string): string {
  let h = 2166136261
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  const hue = (h >>> 0) % 360
  return `oklch(0.66 0.12 ${hue})`
}
