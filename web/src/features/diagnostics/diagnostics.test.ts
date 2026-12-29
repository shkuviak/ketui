import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { timestampFromMs } from '@bufbuild/protobuf/wkt'
import { LogEntry_Level, LogEntrySchema, Task_Kind, TaskSchema } from '@/gen/ketui/v1/diagnostics_pb'
import { attrsText, filterLogs } from './logs'
import { formatElapsed, ongoingRows, paceOf, SLOW_MS, STUCK_MS, taskDetail, taskTitle } from './tasks'

let id = 0n
const task = (context: string, subject: string, startedMs: number, kind = Task_Kind.LOAD) => create(TaskSchema, { id: ++id, context, subject, kind, started: timestampFromMs(startedMs) })

describe('ongoing tasks', () => {
  it('puts the longest running first, and the queued requests of a Context in one row', () => {
    const rows = ongoingRows([
      task('dev', 'pods', 5000),
      task('dev', '', 4000, Task_Kind.QUEUED),
      task('dev', '', 2000, Task_Kind.QUEUED),
      task('prod', '', 6000, Task_Kind.QUEUED),
      task('prod', 'nodes', 1000),
    ])
    expect(rows.map((r) => [r.context, r.title, r.started])).toEqual([
      ['prod', 'Fetch nodes', 1000],
      ['dev', '2 requests waiting for their turn', 2000],
      ['dev', 'Fetch pods', 5000],
      ['prod', '1 request waiting for its turn', 6000],
    ])
  })

  it('words what a task does', () => {
    const load = create(TaskSchema, { kind: Task_Kind.LOAD, subject: 'events', namespace: 'payments', metadataOnly: true })
    expect([taskTitle(load), taskDetail(load)]).toEqual(['Fetch events', 'namespace payments, metadata only'])
    const request = create(TaskSchema, { kind: Task_Kind.REQUEST, subject: 'GET /api/v1/pods', priority: 'user' })
    expect([taskTitle(request), taskDetail(request)]).toEqual(['GET /api/v1/pods', 'user'])
    expect(taskTitle(create(TaskSchema, { kind: Task_Kind.DISCOVERY }))).toBe('Fetch the kinds (CRDs included)')
  })

  it('tells slow from stuck', () => {
    expect(paceOf(0, SLOW_MS - 1)).toBe('ok')
    expect(paceOf(0, SLOW_MS)).toBe('slow')
    expect(paceOf(0, STUCK_MS)).toBe('stuck')
  })

  it('writes durations', () => {
    expect(formatElapsed(1000, 1040)).toBe('40 ms')
    expect(formatElapsed(1000, 4200)).toBe('3.2 s')
    expect(formatElapsed(1000, 81_000)).toBe('1m20s')
    expect(formatElapsed(2000, 1000)).toBe('0 ms') // the clock ticks once a second: a task can be newer
  })
})

describe('Backend logs', () => {
  const entry = (level: LogEntry_Level, message: string, attrs: Array<[string, string]> = []) =>
    create(LogEntrySchema, { level, message, attrs: attrs.map(([key, value]) => ({ key, value })) })

  it('quotes the values with spaces', () => {
    expect(attrsText(entry(LogEntry_Level.INFO, 'm', [['context', 'dev'], ['err', 'not found'], ['empty', '']]))).toBe('context=dev err="not found" empty=""')
  })

  it('filters on every word of the line, and on the level', () => {
    const logs = [entry(LogEntry_Level.INFO, 'kinds discovered', [['context', 'dev']]), entry(LogEntry_Level.WARN, 'watch failed', [['context', 'dev']]), entry(LogEntry_Level.ERROR, 'watch failed', [['context', 'prod']])]
    const messages = (filter: string, warnings = false) => filterLogs(logs, filter, warnings).map((e) => logs.indexOf(e))
    expect(messages('')).toEqual([0, 1, 2])
    expect(messages('DEV watch')).toEqual([1])
    expect(messages('', true)).toEqual([1, 2])
  })
})
