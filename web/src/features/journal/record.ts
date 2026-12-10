import type { Summary } from '@/gen/ketui/v1/types_pb'
import type { CommandRun } from '@/store/commands'
import { journal, recording, type EntryRef } from '@/store/investigations'
import type { SelRef } from '@/store/tabs'

/**
 * What KETUI records in the running Investigation (US-19). Each helper is a no-op when none runs,
 * so callers just call it after their action.
 */

export function refOf(t: SelRef): EntryRef {
  return { context: t.context, kind: { group: t.kind.group, kind: t.kind.kind, version: t.kind.version }, namespace: t.namespace, name: t.name }
}

/** `deployment/api`, `certificate.cert-manager.io/web`. */
export function resourceName(t: Pick<SelRef, 'kind' | 'name'>): string {
  const k = t.kind.kind.toLowerCase()
  return `${t.kind.group ? `${k}.${t.kind.group}` : k}/${t.name}`
}

/** The kubectl command line equivalent to an action on a resource. */
export function kubectl(t: Pick<SelRef, 'context' | 'namespace' | 'kind' | 'name'>, args: string): string {
  const ns = t.namespace ? ` -n ${t.namespace}` : ''
  return `kubectl --context ${t.context}${ns} ${args.replace('{}', resourceName(t))}`
}

/**
 * Records a single-resource action. `text` is past tense with `{}` for the resource ("Scaled {}
 * to 3"), `args` the kubectl arguments the same way ("scale {} --replicas=3").
 */
export function recordAction(t: SelRef, text: string, args: string, error?: string) {
  if (!recording()) return
  const what = text.replace('{}', resourceName(t))
  journal.record({
    kind: 'action',
    text: error ? `${what} failed` : what,
    ref: refOf(t),
    ok: !error,
    command: kubectl(t, args),
    ...(error ? { detail: error, lang: 'text' } : {}),
  })
}

/** Records a bulk action: one entry, the per-resource results as its detail. */
export function recordBulk(verb: string, results: Array<{ item: SelRef; error?: string }>, args: string) {
  if (!recording() || !results.length) return
  const failed = results.filter((r) => r.error)
  const lines = results.map((r) => `${r.error ? '✗' : '✓'} ${r.item.context}/${r.item.namespace ? `${r.item.namespace}/` : ''}${resourceName(r.item)}${r.error ? ` — ${r.error}` : ''}`)
  journal.record({
    kind: 'action',
    text: `${verb} ${results.length} resources${failed.length ? ` (${failed.length} failed)` : ''}`,
    ok: !failed.length,
    command: results.map((r) => kubectl(r.item, args)).join('\n'),
    detail: lines.join('\n'),
    lang: 'text',
  })
}

/** Records a finished custom command or drain run, with its command line and the end of its output. */
export function recordRun(r: CommandRun) {
  if (!recording() || r.state === 'queued' || r.state === 'running') return
  const output = r.output.map((c) => c.text).join('')
  const status = r.state === 'ok' ? '' : r.state === 'cancelled' ? ' (cancelled)' : ` failed${r.code !== undefined ? ` (exit ${r.code})` : ''}`
  journal.record({
    kind: 'command',
    text: `${r.label} ${resourceName(r.target)}${status}`,
    ref: refOf(r.target),
    ok: r.state === 'ok',
    // Built-in runs (drain) have no program: their kubectl equivalent instead.
    command: r.argv.length ? shellJoin(r.argv) : kubectl(r.target, `${r.label.toLowerCase()} {}`),
    detail: (output || r.error || '').trimEnd() || undefined,
    lang: 'text',
  })
}

/** Records an applied YAML edit with its diff. */
export function recordEdit(t: SelRef, before: string, after: string, error?: string) {
  if (!recording()) return
  journal.record({
    kind: 'edit',
    text: error ? `Edit of ${resourceName(t)} failed` : `Edited ${resourceName(t)}`,
    ref: refOf(t),
    ok: !error,
    command: kubectl(t, 'edit {}'),
    detail: [error, lineDiff(before, after)].filter(Boolean).join('\n\n'),
    lang: 'diff',
  })
}

/** Pins a resource as evidence, with what its row shows (status and columns). */
export function pinResource(t: SelRef, s?: Summary): boolean {
  if (!recording()) return false
  const fields = s ? Object.entries(s.fields).filter(([, v]) => v !== '') : []
  const status = s?.status || s?.fields.status
  const labels = s ? Object.entries(s.labels).map(([k, v]) => `  ${k}: ${v}`) : []
  const detail = [status && `status: ${status}`, ...fields.filter(([k]) => k !== 'status').map(([k, v]) => `${k}: ${v}`), ...(labels.length ? ['labels:', ...labels] : [])].filter(Boolean).join('\n')
  return journal.record({ kind: 'pin', text: `Pinned ${resourceName(t)}${status ? ` (${status})` : ''}`, ref: refOf(t), detail: detail || undefined, lang: 'yaml' })
}

function shellJoin(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ')
}

/**
 * A unified-style line diff (`-` removed, `+` added, 2 lines of context, `@@` between hunks).
 * Plain LCS: fine for the size of one resource's YAML.
 */
export function lineDiff(before: string, after: string, context = 2): string {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length * b.length > 4_000_000) return '(too large to diff)'
  const n = a.length
  const m = b.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const ops: Array<{ t: ' ' | '-' | '+'; s: string }> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: ' ', s: a[i++] })
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) ops.push({ t: '-', s: a[i++] })
    else ops.push({ t: '+', s: b[j++] })
  }
  while (i < n) ops.push({ t: '-', s: a[i++] })
  while (j < m) ops.push({ t: '+', s: b[j++] })
  const keep = ops.map((o, k) => o.t !== ' ' || ops.slice(Math.max(0, k - context), k + context + 1).some((x) => x.t !== ' '))
  const out: string[] = []
  let gap = false
  ops.forEach((o, k) => {
    if (!keep[k]) {
      gap = true
      return
    }
    if (gap && out.length) out.push('@@')
    gap = false
    out.push(`${o.t}${o.s}`)
  })
  return out.length ? out.join('\n') : '(no changes)'
}
