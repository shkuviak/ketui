import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { ACCENTS, commonAccent, contextTone } from './accent'

it('every accent has its colour in index.css', () => {
  const css = readFileSync('src/index.css', 'utf8')
  for (const a of ACCENTS) expect(css).toContain(`[data-accent='${a}']`)
})

it('an accent replaces the red of a Protected Context; an unknown one is ignored', () => {
  expect(contextTone({ protected: true, accent: 'teal' })).toEqual({ className: 'text-accent', 'data-accent': 'teal' })
  expect(contextTone({ protected: true, accent: 'mauve' })).toEqual({ className: 'text-protected' })
  expect(contextTone(undefined, 'text-fg-muted')).toEqual({ className: 'text-fg-muted' })
})

it('a fleet has an accent only when its members share it', () => {
  expect(commonAccent([{ accent: 'teal' }, { accent: 'teal' }])).toBe('teal')
  expect(commonAccent([{ accent: 'teal' }, { accent: '' }])).toBeUndefined()
  expect(commonAccent([])).toBeUndefined()
})
