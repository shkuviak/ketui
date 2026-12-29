import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Capability, Health } from '@/gen/ketui/v1/types_pb'
import { effectiveSource, issueText, leaves, treeFromJson, validate } from '@/features/layout/tree'
import { relationTitle } from '@/features/layout/views'
import { listKinds, RELATION_NAMES } from './kinds'
import { finding, memoryOf } from './problems'
import { hpaState, podState, summarize } from './summary'
import type { Obj, World, WorkloadStatus } from './world'

// Contract cases shared with the Backend (testdata/contract/README.md): the mock must follow the
// Backend's rules, which internal/kube/contract_cases_test.go checks against the same files.
const read = <T,>(name: string): T => JSON.parse(readFileSync(resolve(process.cwd(), '../testdata/contract', name), 'utf8')) as T

interface PodCase {
  name: string
  phase: string
  node: string
  deleting?: boolean
  containers: Array<{ state: string; ready: boolean; restarts?: number }>
  want: { status: string; health: string }
}

type HPACase = NonNullable<Obj['manifest']> & { name: string; want: Record<string, string> }

interface ObjectCase {
  name: string
  object: { kind: string }
  /** The same object as the mock's World holds it, and its workload's computed status. */
  mock: Partial<Obj> & { workload?: Partial<WorkloadStatus> }
  want: { status: string; health: string; fields?: Record<string, string> }
  problem: { severity: string; reason: string } | null
}

const DATES = new Set(['start', 'end', 'lastSchedule', 'lastReconcile'])
const readObjects = () =>
  JSON.parse(readFileSync(resolve(process.cwd(), '../testdata/contract/objects.json'), 'utf8'), (k, v: unknown) => (DATES.has(k) ? new Date(v as string) : v)) as ObjectCase[]

describe('mock contract', () => {
  it.each(read<PodCase[]>('pod-status.json').map((c) => [c.name, c] as const))('pod status: %s', (_, c) => {
    const o = {
      kind: 'Pod',
      deleting: !!c.deleting,
      pod: { phase: c.phase, node: c.node, containers: c.containers.map((x, i) => ({ name: `c${i}`, image: 'img', ready: x.ready, restarts: x.restarts ?? 0, state: x.state })) },
    } as unknown as Obj
    const got = podState(o)
    expect({ status: got.status, health: Health[got.health] }).toEqual(c.want)
  })

  it.each(read<HPACase[]>('hpa.json').map((c) => [c.name, c] as const))('HPA: %s', (_, c) => {
    const { fields, health } = hpaState(c)
    expect({ ...fields, health: Health[health] }).toEqual(c.want)
  })

  it.each(readObjects().map((c) => [c.name, c] as const))('object: %s', (name, c) => {
    const { workload, ...state } = c.mock
    const o: Obj = { uid: name, kind: c.object.kind, ns: 'ns', name: 'x', rv: '1', created: new Date('2020-01-01T00:00:00Z'), labels: {}, annotations: {}, owners: [], deleting: false, ...state }
    const w = { context: 'ctx', quietNamespaces: new Set(), eventsOf: () => [], ownedBy: () => [], countKind: () => 1, get: () => undefined, workloadStatus: () => workload } as unknown as World
    const { status, health, fields } = summarize(w, o)
    expect({ status, health: Health[health] }).toEqual({ status: c.want.status, health: c.want.health })
    delete fields.age
    if (c.want.fields) expect(fields).toEqual(c.want.fields)
    const f = finding(w, o, memoryOf(w), new Date())
    expect(f ? { severity: Health[f.severity], reason: f.reason } : null).toEqual(c.problem)
  })

  it('titles of Relations before the Backend gave them', () => {
    for (const [name, { title }] of Object.entries(read<Record<string, { title: string }>>('relations.json'))) expect(relationTitle(name)).toBe(title)
  })

  it('capabilities of each kind', () => {
    const want = read<Record<string, string[]>>('capabilities.json')
    const got = Object.fromEntries(listKinds().map((k) => [`${k.group}/${k.kind}`, k.capabilities.map((c) => Capability[c]).sort()]))
    // Every kind the mock has: as listed, else none (a custom resource without a scale subresource).
    for (const [kind, caps] of Object.entries(got)) expect(caps, kind).toEqual([...(want[kind] ?? [])].sort())
  })

  it('column keys of each typed kind', () => {
    const want = read<Record<string, string[]>>('columns.json')
    const got = Object.fromEntries(listKinds().filter((k) => want[`${k.group}/${k.kind}`]).map((k) => [`${k.group}/${k.kind}`, k.columns.map((c) => c.key)]))
    expect(got).toEqual(Object.fromEntries(Object.keys(got).map((id) => [id, want[id]])))
  })

  // Valid = the case says which Pane each Pane follows ('' = none).
  it.each(read<Array<{ name: string; root: unknown; sources?: Record<string, string> }>>('layout-rules.json').map((c) => [c.name, c] as const))('Layout rule: %s', (_, c) => {
    const root = treeFromJson(c.root)
    const issues = validate(root, { relations: RELATION_NAMES }).map(issueText)
    if (!c.sources) return expect(issues).not.toEqual([])
    expect(issues).toEqual([])
    expect(Object.fromEntries(leaves(root).map((p) => [p.id, effectiveSource(root, p.id) ?? '']))).toEqual(c.sources)
  })
})
