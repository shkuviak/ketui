import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { timestampFromMs } from '@bufbuild/protobuf/wkt'
import { Health, ProblemSchema, type Problem } from '@/gen/ketui/v1/types_pb'
import { matchesProblem, problemId, problemRows } from './problems'
import { countBySeverity } from './store'

function prob(kind: string, ns: string, name: string, severity: Health, reason: string, sinceMs: number, message = '', count = 1): Problem {
  return create(ProblemSchema, {
    summary: { ref: { context: 'c', kind: { group: '', version: 'v1', kind }, namespace: ns, name, uid: `${kind}-${name}` } },
    severity,
    reason,
    message,
    since: timestampFromMs(sinceMs),
    count,
  })
}

// Backend order: severity desc, then most recent first.
const list = [
  prob('Pod', 'a', 'api-1', Health.ERROR, 'CrashLoopBackOff', 3000, 'restarted 4×'),
  prob('Deployment', 'a', 'api', Health.ERROR, 'Unavailable', 1000, '0/2 replicas ready'),
  prob('Pod', 'b', 'web-1', Health.WARNING, 'Unhealthy', 5000, 'Readiness probe failed', 7),
  prob('Pod', 'b', 'web-1', Health.WARNING, 'FailedMount', 4000, 'MountVolume.SetUp failed', 2),
]

describe('problems model', () => {
  it('row ids stay unique when one resource has several event problems', () => {
    expect(new Set(list.map(problemId)).size).toBe(list.length)
  })

  it('sorts by severity by default, keeping the Backend order as tie-break', () => {
    const rows = problemRows(list, '', { id: 'severity', desc: true })
    expect(rows.map((p) => p.reason)).toEqual(['CrashLoopBackOff', 'Unavailable', 'Unhealthy', 'FailedMount'])
    const asc = problemRows(list, '', { id: 'severity', desc: false })
    expect(asc[0].severity).toBe(Health.WARNING)
  })

  it('sorts by any column', () => {
    expect(problemRows(list, '', { id: 'since', desc: true }).map((p) => p.reason)[0]).toBe('Unhealthy')
    expect(problemRows(list, '', { id: 'count', desc: true })[0].count).toBe(7)
    expect(problemRows(list, '', { id: 'name', desc: false })[0].summary?.ref?.name).toBe('api')
  })

  it('filters by fuzzy name or words of namespace / kind / reason / message', () => {
    expect(problemRows(list, 'web1', { id: 'severity', desc: true })).toHaveLength(2)
    expect(matchesProblem(list[2], 'readiness')).toBe(true)
    expect(matchesProblem(list[1], 'deployment')).toBe(true)
    expect(matchesProblem(list[1], 'b/')).toBe(false)
    expect(problemRows(list, 'mount failed', { id: 'severity', desc: true }).map((p) => p.reason)).toEqual(['FailedMount'])
  })

  it('counts severities for the status-bar badge', () => {
    expect(countBySeverity(list)).toEqual({ errors: 2, warnings: 2 })
  })
})
