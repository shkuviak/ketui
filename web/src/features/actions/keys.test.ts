import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Capability } from '@/gen/ketui/v1/types_pb'
import { ACTIONS } from './actions'

// The Backend decides each kind's capabilities (testdata/contract/capabilities.json); actions share
// keys across kinds (`s` Shell / Scale, `u` cordon / suspend) on the promise that no kind gets both.
const contract = JSON.parse(readFileSync(resolve(process.cwd(), '../testdata/contract/capabilities.json'), 'utf8')) as Record<string, string[]>

const applicable = (caps: ReadonlySet<Capability>) => ACTIONS.filter((a) => a.needs === undefined || caps.has(a.needs))

describe('action keys', () => {
  const kinds: Array<[string, Capability[]]> = [
    ...Object.entries(contract).map(([k, caps]): [string, Capability[]] => [k, caps.map((c) => Capability[c as keyof typeof Capability])]),
    // A custom resource with a scale subresource.
    ['example.com/Widget (scale subresource)', [Capability.SCALE]],
  ]
  it.each(kinds)('no two actions of %s share a key', (_, caps) => {
    const seen = new Map<string, string>()
    for (const a of applicable(new Set(caps))) {
      for (const k of a.keys) {
        expect(seen.get(k), `key ${k}: ${seen.get(k)} and ${a.id}`).toBeUndefined()
        seen.set(k, a.id)
      }
    }
  })
})
