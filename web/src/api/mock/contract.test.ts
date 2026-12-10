import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Capability, Health } from '@/gen/ketui/v1/types_pb'
import { listKinds } from './kinds'
import { podState } from './summary'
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

  it('capabilities of each kind', () => {
    const want = read<Record<string, string[]>>('capabilities.json')
    const got = Object.fromEntries(listKinds().map((k) => [`${k.group}/${k.kind}`, k.capabilities.map((c) => Capability[c]).sort()]))
    for (const [kind, caps] of Object.entries(want)) expect(got[kind], kind).toEqual([...caps].sort())
  })
})
