import { describe, expect, it } from 'vitest'
import { ACTIONS } from '@/features/actions/actions'
import { appCommands, appKeyBindings, appPaletteItems, keyLabel } from './appCommands'

describe('App Commands', () => {
  it('binds no key twice', () => {
    const keys = appCommands().flatMap((c) => c.keys ?? [])
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('never takes a resource action key', () => {
    const actionKeys = new Set(ACTIONS.flatMap((a) => a.keys))
    for (const c of appCommands()) for (const k of c.keys ?? []) expect(actionKeys.has(k), `${c.id}: ${k}`).toBe(false)
  })

  it("shows the command's real key as its Command Bar hint", () => {
    const items = appPaletteItems('t1', '')
    for (const c of appCommands()) {
      const item = items.find((i) => i.id === `cmd:${c.id}`)
      if (!c.run) {
        expect(item, c.id).toBeUndefined()
        continue
      }
      if (c.keys?.length) expect(item?.hint, c.id).toBe(keyLabel(c.keys[0]))
    }
    expect(items.find((i) => i.id === 'cmd:new-tab')?.hint).toBe('Alt T')
    expect(items.find((i) => i.id === 'cmd:timeline')?.hint).toBe('T')
  })

  it('gives every key a binding, and keeps the ones that work while typing', () => {
    const b = appKeyBindings()
    for (const c of appCommands()) for (const k of c.keys ?? []) expect(b.some((x) => x.keys.includes(k)), k).toBe(true)
    expect(b.find((x) => x.keys.includes('alt+t'))?.inInput).toBe(true)
    // `H` doesn't fire in an input, `Alt+H` does (hidden from the help).
    expect(b.find((x) => x.keys.includes('H'))?.inInput).toBe(false)
    expect(b.find((x) => x.inInput && x.keys.includes('alt+h'))?.hidden).toBe(true)
  })

  it('ranks an exact alias first, with or without `:`', () => {
    const boosted = (q: string) => appPaletteItems('t1', q).filter((i) => (i.boost ?? 0) > 0).map((i) => i.id)
    expect(boosted(':tl')).toEqual(['cmd:timeline'])
    expect(boosted('Port-Forwards')).toEqual(['cmd:portforwards'])
    expect(boosted(':theme   dark')).toEqual(['cmd:theme-dark'])
    expect(boosted('time')).toEqual([])
  })

  it('writes keys the way the help does', () => {
    expect(keyLabel('alt+t')).toBe('Alt T')
    expect(keyLabel('ctrl+k')).toBe('Ctrl K')
    expect(keyLabel('alt+arrowright')).toBe('Alt Arrowright')
    expect(keyLabel('!')).toBe('!')
    expect(keyLabel('T')).toBe('T')
  })
})
