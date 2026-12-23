import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Capability, Health } from '@/gen/ketui/v1/types_pb'
import { listKinds } from './kinds'
import { hpaState, podState } from './summary'
import type { Obj } from './world'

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
})
