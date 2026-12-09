import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { timestampFromMs } from '@bufbuild/protobuf/wkt'
import { EventDetailSchema, SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { makeRef } from '@/lib/k8s'
import { buildLanes, clockTime, laneSel, position, ticks } from './timeline'

const MIN = 60_000
const NOW = Date.UTC(2026, 11, 10, 14, 0, 0)
const POD = { group: '', version: 'v1', kind: 'Pod' }
const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }

let n = 0
function ev(o: { kind?: typeof POD; ns?: string; name: string; uid?: string; type?: string; reason: string; message?: string; count?: number; firstAgo?: number; lastAgo: number }): Summary {
  n++
  return create(SummarySchema, {
    ref: makeRef('kind-dev', { group: '', version: 'v1', kind: 'Event' }, o.ns ?? 'shop', `${o.name}.${n}`, `ev-${n}`),
    detail: {
      case: 'event',
      value: create(EventDetailSchema, {
        type: o.type ?? 'Normal',
        reason: o.reason,
        message: o.message ?? '',
        count: o.count ?? 1,
        lastSeen: timestampFromMs(NOW - o.lastAgo),
        firstSeen: timestampFromMs(NOW - (o.firstAgo ?? o.lastAgo)),
        involved: makeRef('kind-dev', o.kind ?? POD, o.ns ?? 'shop', o.name, o.uid ?? `uid-${o.name}`),
      }),
    },
  })
}

const opts = { now: NOW, windowMs: 60 * MIN, filter: '', warningsOnly: false }

describe('buildLanes', () => {
  const events = [
    ev({ name: 'api-1', reason: 'Scheduled', lastAgo: 40 * MIN }),
    ev({ name: 'api-1', type: 'Warning', reason: 'BackOff', message: 'Back-off restarting failed container', count: 12, firstAgo: 30 * MIN, lastAgo: 1 * MIN }),
    ev({ kind: DEPLOY, name: 'api', reason: 'ScalingReplicaSet', message: 'Scaled up replica set api-7f to 3', lastAgo: 41 * MIN }),
    ev({ name: 'worker-1', reason: 'Pulled', lastAgo: 10 * MIN }),
    ev({ name: 'old-1', reason: 'Killing', lastAgo: 75 * MIN }),
  ]

  it('groups events by resource, most recently active first, events oldest first', () => {
    const lanes = buildLanes(events, opts)
    expect(lanes.map((l) => l.name)).toEqual(['api-1', 'worker-1', 'api'])
    const api1 = lanes[0]
    expect(api1.events.map((e) => e.reason)).toEqual(['Scheduled', 'BackOff'])
    expect(api1.warnings).toBe(1)
    expect(api1.occurrences).toBe(13)
    expect(api1.events[1].first).toBe(NOW - 30 * MIN)
    expect(laneSel(api1)).toEqual({ context: 'kind-dev', uid: 'uid-api-1', name: 'api-1', namespace: 'shop', kind: POD })
  })

  it('keeps only the events last seen inside the window', () => {
    expect(buildLanes(events, { ...opts, windowMs: 15 * MIN }).map((l) => l.name)).toEqual(['api-1', 'worker-1'])
    expect(buildLanes(events, opts).some((l) => l.name === 'old-1')).toBe(false)
  })

  it('shows warnings only on demand', () => {
    const lanes = buildLanes(events, { ...opts, warningsOnly: true })
    expect(lanes.map((l) => l.name)).toEqual(['api-1'])
    expect(lanes[0].events.map((e) => e.reason)).toEqual(['BackOff'])
  })

  it('filters by name (fuzzy) or by every word of kind, reason and message', () => {
    expect(buildLanes(events, { ...opts, filter: 'wrk' }).map((l) => l.name)).toEqual(['worker-1'])
    expect(buildLanes(events, { ...opts, filter: 'deployment scaled' }).map((l) => l.name)).toEqual(['api'])
    const backoff = buildLanes(events, { ...opts, filter: 'back-off' })
    expect(backoff.map((l) => l.name)).toEqual(['api-1'])
    expect(backoff[0].events.map((e) => e.reason)).toEqual(['BackOff'])
  })

  it('never places an event after now (clock skew)', () => {
    const lanes = buildLanes([ev({ name: 'skewed', reason: 'Started', lastAgo: -5 * MIN })], opts)
    expect(lanes[0].events[0].last).toBe(NOW)
  })
})

describe('axis', () => {
  it('maps times to % of the window, clamped', () => {
    expect(position(NOW, NOW, 60 * MIN)).toBe(100)
    expect(position(NOW - 30 * MIN, NOW, 60 * MIN)).toBe(50)
    expect(position(NOW - 90 * MIN, NOW, 60 * MIN)).toBe(0)
  })

  it('puts ticks on round clock times inside the window', () => {
    const t = ticks(NOW + 3 * MIN, 60 * MIN)
    expect(t.length).toBeGreaterThan(3)
    expect(t.length).toBeLessThanOrEqual(7)
    const step = t[1] - t[0]
    expect(t.every((x) => x % step === 0 && x > NOW + 3 * MIN - 60 * MIN && x <= NOW + 3 * MIN)).toBe(true)
    expect(ticks(NOW, 15 * MIN).every((x, i, a) => i === 0 || x - a[i - 1] <= 5 * MIN)).toBe(true)
  })

  it('formats clock times', () => {
    const d = new Date(2026, 0, 1, 9, 5, 7).getTime()
    expect(clockTime(d)).toBe('09:05')
    expect(clockTime(d, true)).toBe('09:05:07')
  })
})
