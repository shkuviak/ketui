import type { Entry, Investigation } from '@/store/investigations'

/**
 * An Investigation as Markdown (US-19.5), ready for an incident writeup or a ticket comment:
 * header, a summary / root cause / fix to fill in, the timeline, the actions taken with their
 * command lines, then the evidence (pins, notes with detail, outputs, diffs).
 */

const pad = (n: number) => String(n).padStart(2, '0')

function time(ms: number): string {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function dateTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time(ms)}`
}

export function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${m % 60 ? pad(m % 60) : ''}`
}

const ICON: Record<Entry['kind'], string> = { start: '▶', stop: '■', page: '👁', action: '⚡', command: '$', edit: '✎', note: '📝', pin: '📌' }

function fence(text: string, lang = ''): string {
  const ticks = text.includes('```') ? '````' : '```'
  return `${ticks}${lang}\n${text}\n${ticks}`
}

function where(e: Entry): string {
  if (!e.ref) return ''
  return ` _(${e.ref.context}${e.ref.namespace ? `/${e.ref.namespace}` : ''})_`
}

export function contextsOf(inv: Investigation): string[] {
  return [...new Set(inv.entries.flatMap((e) => (e.ref ? [e.ref.context] : [])))]
}

export function toMarkdown(inv: Investigation, now = Date.now()): string {
  const end = inv.endedAt ?? now
  const ctxs = contextsOf(inv)
  const out: string[] = [`# ${inv.title}`, '']
  const meta = [
    inv.ticket && `**Ticket:** ${inv.ticket}`,
    `**Started:** ${dateTime(inv.startedAt)}`,
    `**${inv.endedAt ? 'Ended' : 'Still running'}:** ${inv.endedAt ? dateTime(inv.endedAt) : dateTime(now)} (${duration(end - inv.startedAt)})`,
    ctxs.length && `**Contexts:** ${ctxs.join(', ')}`,
  ].filter(Boolean)
  out.push(meta.join(' · '), '')
  out.push('## Summary', '', '_What happened, in two lines._', '')
  out.push('## Root cause', '', '_Why it happened._', '')
  out.push('## Fix', '', '_What fixed it, and what remains to do._', '')

  out.push('## Timeline', '')
  for (const e of inv.entries) {
    const flag = e.ok === false ? ' ❌' : ''
    out.push(`- \`${time(e.at)}\` ${ICON[e.kind]} ${e.kind === 'note' ? e.text.split('\n')[0] : e.text}${where(e)}${flag}`)
  }
  out.push('')

  const actions = inv.entries.filter((e) => (e.kind === 'action' || e.kind === 'command' || e.kind === 'edit') && e.command)
  if (actions.length) {
    out.push('## Actions taken', '')
    actions.forEach((e, i) => {
      out.push(`${i + 1}. \`${time(e.at)}\` ${e.text}${e.ok === false ? ' ❌' : ''}`, '', fence(e.command!, 'sh').replace(/^/gm, '   '), '')
    })
  }

  const evidence = inv.entries.filter((e) => e.detail || (e.kind === 'note' && e.text.includes('\n')))
  if (evidence.length) {
    out.push('## Evidence', '')
    for (const e of evidence) {
      out.push(`### \`${time(e.at)}\` ${ICON[e.kind]} ${e.kind === 'note' ? 'Note' : e.text}${where(e)}`, '')
      if (e.kind === 'note') out.push(e.text, '')
      if (e.detail) out.push(fence(e.detail, e.lang ?? 'text'), '')
    }
  }
  return out.join('\n').trimEnd() + '\n'
}

/** File name for a download: `2026-12-10-SUP-1234-payments-502s.md`. */
export function fileName(inv: Investigation): string {
  const d = new Date(inv.startedAt)
  const slug = `${inv.ticket ?? ''} ${inv.ticket && inv.title === inv.ticket ? '' : inv.title}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}${slug ? `-${slug}` : ''}.md`
}
