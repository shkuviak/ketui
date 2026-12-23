import { describe, expect, it } from 'vitest'
import { metricValues } from './columns'

describe('metricValues', () => {
  it('leaves the names out', () => {
    expect(metricValues('cpu 45%/80%')).toBe('45%/80%')
    expect(metricValues('cpu[app] ?/80%, rabbitmq_queue_messages_ready 33.3/100')).toBe('?/80%, 33.3/100')
  })

  it("isn't for another kind's `metrics`, or none", () => {
    expect(metricValues('enabled')).toBeUndefined()
    expect(metricValues('cpu 45%/80%, on')).toBeUndefined()
    expect(metricValues('')).toBeUndefined()
  })
})
