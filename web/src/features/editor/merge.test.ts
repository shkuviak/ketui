import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { diffObjects, mergeEdits } from './merge'

const original = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  resourceVersion: "100"
  labels:
    app: api
    tier: backend
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: api
          image: api:1.0
status:
  readyReplicas: 3
`

describe('mergeEdits', () => {
  it('re-applies my edits on top of the latest version', () => {
    const mine = original.replace('replicas: 3', 'replicas: 5').replace('    tier: backend\n', '    tier: backend\n    team: payments\n')
    const current = original
      .replace('resourceVersion: "100"', 'resourceVersion: "105"')
      .replace('image: api:1.0', 'image: api:1.1')
      .replace('readyReplicas: 3', 'readyReplicas: 2')
    const r = mergeEdits(original, mine, current)
    const out = parse(r.text)
    expect(out.spec.replicas).toBe(5)
    expect(out.metadata.labels.team).toBe('payments')
    // Cluster-side change is kept.
    expect(out.spec.template.spec.containers[0].image).toBe('api:1.1')
    // Server-owned fields come from the latest version.
    expect(out.metadata.resourceVersion).toBe('105')
    expect(out.status.readyReplicas).toBe(2)
    expect(r.overlaps).toEqual([])
  })

  it('handles deletions and reports overlapping changes', () => {
    const mine = original.replace('    tier: backend\n', '').replace('replicas: 3', 'replicas: 4')
    const current = original.replace('replicas: 3', 'replicas: 6')
    const r = mergeEdits(original, mine, current)
    const out = parse(r.text)
    expect(out.metadata.labels.tier).toBeUndefined()
    expect(out.spec.replicas).toBe(4)
    expect(r.overlaps).toEqual(['spec.replicas'])
  })

  it('ignores edits to status and resourceVersion', () => {
    const mine = original.replace('readyReplicas: 3', 'readyReplicas: 9').replace('"100"', '"1"')
    expect(diffObjects(parse(original), parse(mine))).toEqual([])
  })

  it('throws on invalid YAML', () => {
    expect(() => mergeEdits(original, 'a: [', original)).toThrow()
  })
})
