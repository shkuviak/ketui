import type { Timestamp } from '@bufbuild/protobuf/wkt'

export function tsToMs(ts: Timestamp | undefined): number {
  if (!ts) return 0
  return Number(ts.seconds) * 1000 + Math.floor(ts.nanos / 1e6)
}

/** k9s/kubectl style compact age: 45s, 12m, 3h, 5d, 2y. */
export function formatAge(fromMs: number, now = Date.now()): string {
  if (!fromMs) return ''
  const secs = Math.max(0, Math.floor((now - fromMs) / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) {
    const restS = secs % 60
    return mins < 10 && restS ? `${mins}m${restS}s` : `${mins}m`
  }
  const hours = Math.floor(mins / 60)
  if (hours < 24) {
    const restM = mins % 60
    return hours < 10 && restM ? `${hours}h${restM}m` : `${hours}h`
  }
  const days = Math.floor(hours / 24)
  if (days < 365) {
    const restH = hours % 24
    return days < 10 && restH ? `${days}d${restH}h` : `${days}d`
  }
  return `${Math.floor(days / 365)}y`
}

export function parseTime(v: string): number {
  const t = Date.parse(v)
  return Number.isNaN(t) ? 0 : t
}
