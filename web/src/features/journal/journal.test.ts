import { beforeEach, describe, expect, it } from 'vitest'
import { DEPLOYMENT, POD } from '@/lib/k8s'
import { activeInvestigation, clip, journal, parseTitle, useInvestigations } from '@/store/investigations'
import type { CommandRun } from '@/store/commands'
import { parseState, serializeState } from '@/store/persist'
import { parseCommand } from '@/features/command-bar/rank'
import { fileName, toMarkdown } from './markdown'
import { journalPaletteItems } from './palette'
import { kubectl, lineDiff, recordAction, recordBulk, recordEdit, recordRun } from './record'

const api = { context: 'prod-eu', uid: 'u1', name: 'api', namespace: 'payments', kind: DEPLOYMENT }
const pod = { context: 'prod-eu', uid: 'u2', name: 'api-7f9c', namespace: 'payments', kind: POD }
const T0 = Date.parse('2026-12-10T14:00:00')

beforeEach(() => useInvestigations.setState({ list: [], active: null }))

describe('investigation journal', () => {
  it('records only while an investigation runs', () => {
    recordAction(api, 'Restarted {}', 'rollout restart {}')
    expect(useInvestigations.getState().list).toEqual([])
    journal.start('SUP-1234 payments 502s', T0)
    recordAction(api, 'Restarted {}', 'rollout restart {}')
    const inv = activeInvestigation()!
    expect(inv).toMatchObject({ title: 'payments 502s', ticket: 'SUP-1234' })
    expect(inv.entries.map((e) => e.kind)).toEqual(['start', 'action'])
    expect(inv.entries[1]).toMatchObject({ text: 'Restarted deployment.apps/api', ok: true, command: 'kubectl --context prod-eu -n payments rollout restart deployment.apps/api' })
    journal.stop(T0 + 60_000)
    expect(activeInvestigation()).toBeUndefined()
    recordAction(api, 'Deleted {}', 'delete {}')
    expect(useInvestigations.getState().list[0].entries.map((e) => e.kind)).toEqual(['start', 'action', 'stop'])
  })

  it('starting another investigation stops the running one', () => {
    journal.start('first', T0)
    journal.start('second', T0 + 1000)
    const [second, first] = useInvestigations.getState().list
    expect(first.endedAt).toBe(T0 + 1000)
    expect(activeInvestigation()?.id).toBe(second.id)
  })

  it('records failures, bulk results, runs and edits', () => {
    journal.start('x', T0)
    recordAction(pod, 'Deleted {}', 'delete {}', 'forbidden')
    recordBulk('Restarted', [{ item: api }, { item: { ...api, name: 'web' }, error: 'not found' }], 'rollout restart {}')
    const run = { label: 'Flux reconcile', target: api, argv: ['flux', 'reconcile', 'kustomization', 'my app'], output: [{ text: 'applied\n', stderr: false }], state: 'ok' } as unknown as CommandRun
    recordRun(run)
    recordEdit(api, 'a: 1\nb: 2\n', 'a: 1\nb: 3\n')
    const [, del, bulk, cmd, edit] = activeInvestigation()!.entries
    expect(del).toMatchObject({ text: 'Deleted pod/api-7f9c failed', ok: false, detail: 'forbidden' })
    expect(bulk).toMatchObject({ text: 'Restarted 2 resources (1 failed)', ok: false })
    expect(bulk.detail).toContain('✗ prod-eu/payments/deployment.apps/web — not found')
    expect(cmd).toMatchObject({ kind: 'command', command: "flux reconcile kustomization 'my app'", detail: 'applied' })
    expect(edit.detail).toContain('-b: 2\n+b: 3')
  })

  it('reads a ticket id from the title', () => {
    expect(parseTitle('SUP-1234 payments 502s')).toEqual({ ticket: 'SUP-1234', title: 'payments 502s' })
    expect(parseTitle('INC-7')).toEqual({ ticket: 'INC-7', title: 'INC-7' })
    expect(parseTitle('dns flakiness')).toEqual({ title: 'dns flakiness' })
  })

  it('keeps the end of long output', () => {
    const c = clip('x'.repeat(10) + 'END', 5)
    expect(c.endsWith('x'.repeat(2) + 'END')).toBe(true)
    expect(c).toContain('8 characters cut')
  })
})

describe('Markdown export', () => {
  it('has the header, sections to fill, timeline, actions and evidence', () => {
    journal.start('SUP-1234 payments 502s', T0)
    journal.record({ kind: 'page', text: 'Opened Pods in payments', ref: { context: 'prod-eu', kind: POD, namespace: 'payments', name: '' }, at: T0 + 60_000 })
    journal.record({ kind: 'note', text: 'api pods OOMKilled after the 14:00 deploy', at: T0 + 120_000 })
    recordAction(api, 'Restarted {}', 'rollout restart {}')
    journal.stop(T0 + 42 * 60_000)
    const md = toMarkdown(useInvestigations.getState().list[0])
    expect(md).toContain('# payments 502s')
    expect(md).toContain('**Ticket:** SUP-1234')
    expect(md).toContain('(42m)')
    expect(md).toContain('**Contexts:** prod-eu')
    expect(md).toContain('## Root cause')
    expect(md).toContain('- `14:01` 👁 Opened Pods in payments _(prod-eu/payments)_')
    expect(md).toContain('- `14:02` 📝 api pods OOMKilled after the 14:00 deploy')
    expect(md).toContain('## Actions taken')
    expect(md).toContain('   kubectl --context prod-eu -n payments rollout restart deployment.apps/api')
  })

  it('names the file after the date, ticket and title', () => {
    const inv = journal.start('SUP-1234 payments 502s', T0)
    expect(fileName(inv)).toBe('2026-12-10-sup-1234-payments-502s.md')
  })
})

describe('saving and the Command Bar', () => {
  it('investigations survive a save and reload, with the running one', () => {
    journal.start('SUP-9 dns', T0)
    journal.note('coredns restarts')
    const json = serializeState([], null, 'system', [], useInvestigations.getState())
    const back = parseState(json)!
    expect(back.investigations).toEqual(useInvestigations.getState().list)
    expect(back.activeInvestigation).toBe(useInvestigations.getState().active)
    expect(parseState(JSON.stringify({ v: 2, activeTab: '', tabs: [], investigations: [{ id: 1 }, 'x'] }))!.investigations).toEqual([])
  })

  it('parses :inv commands', () => {
    expect(parseCommand(':inv start SUP-1 payments 502s', [])).toEqual({ type: 'inv', sub: 'start', arg: 'SUP-1 payments 502s' })
    expect(parseCommand('inv', [])).toEqual({ type: 'inv', sub: '', arg: '' })
  })

  it('offers start with the typed title first, and note/stop only while recording', () => {
    const typed = journalPaletteItems({ sub: 'start', arg: 'dns flakes' }, false)
    expect(typed.find((i) => i.boost === 6000)?.title).toBe('Start investigation “dns flakes”')
    expect(typed.some((i) => i.id === 'inv:stop')).toBe(false)
    expect(journalPaletteItems(null, true).some((i) => i.id === 'inv:stop')).toBe(true)
  })
})

describe('kubectl and diff helpers', () => {
  it('builds kubectl lines, without -n for cluster-scoped resources', () => {
    expect(kubectl({ ...api, namespace: '' }, 'cordon {}')).toBe('kubectl --context prod-eu cordon deployment.apps/api')
  })

  it('diffs lines with context and hunks', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n')
    const after = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'H'].join('\n')
    expect(lineDiff(before, after, 1)).toBe([' a', '-b', '+B', ' c', '@@', ' g', '-h', '+H'].join('\n'))
    expect(lineDiff('x', 'x')).toBe('(no changes)')
  })
})
