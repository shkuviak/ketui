import { LogEntry_Level, type LogEntry } from '@/gen/ketui/v1/diagnostics_pb'
import { tsToMs } from '@/lib/time'

export const LEVEL_NAME: Record<LogEntry_Level, string> = {
  [LogEntry_Level.UNSPECIFIED]: '',
  [LogEntry_Level.DEBUG]: 'DEBUG',
  [LogEntry_Level.INFO]: 'INFO',
  [LogEntry_Level.WARN]: 'WARN',
  [LogEntry_Level.ERROR]: 'ERROR',
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

/** Local time of an entry: `14:03:07.120`. */
export function clockTime(e: LogEntry): string {
  const d = new Date(tsToMs(e.time))
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

/** An entry's attributes as `key=value`, quoted when a value has spaces. */
export function attrsText(e: LogEntry): string {
  return e.attrs.map((a) => `${a.key}=${a.value === '' || /[\s"=]/.test(a.value) ? JSON.stringify(a.value) : a.value}`).join(' ')
}

export function logLine(e: LogEntry): string {
  return [clockTime(e), LEVEL_NAME[e.level], e.message, attrsText(e)].filter(Boolean).join(' ')
}

/** The entries whose line has every word of the filter; `warnings` leaves out the levels below WARN. */
export function filterLogs(entries: readonly LogEntry[], filter: string, warnings: boolean): LogEntry[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter((e) => {
    if (warnings && e.level < LogEntry_Level.WARN) return false
    if (!words.length) return true
    const line = logLine(e).toLowerCase()
    return words.every((w) => line.includes(w))
  })
}
