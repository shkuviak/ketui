import { describe, expect, it, vi } from 'vitest'
import { eventCombo, KeyDispatcher, LEVEL, normalizeCombo, type KeyEventLike } from './dispatcher'

function ev(key: string, mods: Partial<KeyEventLike> = {}): KeyEventLike {
  return { key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, target: null, ...mods }
}

describe('combo normalisation', () => {
  it('normalises names and modifier order', () => {
    expect(normalizeCombo('Ctrl+K')).toBe('ctrl+k')
    expect(normalizeCombo('shift+Tab')).toBe('shift+tab')
    expect(normalizeCombo('esc')).toBe('escape')
    expect(normalizeCombo('G')).toBe('G')
    expect(normalizeCombo('alt+ArrowLeft')).toBe('alt+arrowleft')
  })
  it('maps events to combos (shift implied for printable keys)', () => {
    expect(eventCombo(ev('G', { shiftKey: true }))).toBe('G')
    expect(eventCombo(ev('?', { shiftKey: true }))).toBe('?')
    expect(eventCombo(ev('Tab', { shiftKey: true }))).toBe('shift+tab')
    expect(eventCombo(ev('k', { ctrlKey: true }))).toBe('ctrl+k')
    // macOS Alt+T produces "†": the physical key is used instead.
    expect(eventCombo(ev('†', { altKey: true, code: 'KeyT' }))).toBe('alt+t')
    expect(eventCombo(ev('¡', { altKey: true, code: 'Digit1' }))).toBe('alt+1')
  })
  it('Shift+Tab is shift+tab whatever name the platform gives it (GTK: ISO_Left_Tab)', () => {
    for (const key of ['Tab', 'ISO_Left_Tab', 'Unidentified']) expect(eventCombo(ev(key, { shiftKey: true, code: 'Tab' }))).toBe('shift+tab')
    expect(eventCombo(ev('Unidentified', { code: 'Tab' }))).toBe('tab')
  })
})

describe('KeyDispatcher scoping', () => {
  it('runs only bindings of active scopes', () => {
    const d = new KeyDispatcher()
    const fn = vi.fn()
    d.register({ keys: ['j'], scope: 'pane:a', description: 'down', handler: fn })
    expect(d.handle(ev('j'))).toBe(false)
    const off = d.activate('pane:a', LEVEL.pane)
    expect(d.handle(ev('j'))).toBe(true)
    off()
    expect(d.handle(ev('j'))).toBe(false)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('deepest active scope wins', () => {
    const d = new KeyDispatcher()
    const calls: string[] = []
    d.register({ keys: ['escape'], scope: 'tab', description: 'back', handler: () => void calls.push('tab') })
    d.register({ keys: ['escape'], scope: 'pane', description: 'clear', handler: () => void calls.push('pane') })
    d.activate('tab', LEVEL.tab)
    d.activate('pane', LEVEL.pane)
    d.handle(ev('Escape'))
    expect(calls).toEqual(['pane'])
  })

  it('falls through when a handler returns false', () => {
    const d = new KeyDispatcher()
    const calls: string[] = []
    d.register({ keys: ['escape'], scope: 'tab', description: 'back', handler: () => void calls.push('tab') })
    d.register({ keys: ['escape'], scope: 'pane', description: 'clear filter', handler: () => (calls.push('pane'), false) })
    d.activate('tab', LEVEL.tab)
    d.activate('pane', LEVEL.pane)
    expect(d.handle(ev('Escape'))).toBe(true)
    expect(calls).toEqual(['pane', 'tab'])
  })

  it('modal scopes block lower scopes', () => {
    const d = new KeyDispatcher()
    const pane = vi.fn()
    const global = vi.fn()
    d.register({ keys: ['j'], scope: 'pane', description: 'down', handler: pane })
    d.register({ keys: ['?'], scope: 'global', description: 'help', handler: global })
    d.activate('global', LEVEL.global)
    d.activate('pane', LEVEL.pane)
    const off = d.activate('overlay:dialog', LEVEL.overlay, true)
    expect(d.handle(ev('j'))).toBe(false)
    expect(d.handle(ev('?'))).toBe(false)
    expect(pane).not.toHaveBeenCalled()
    off()
    expect(d.handle(ev('j'))).toBe(true)
  })

  it('later-activated scope of the same level wins', () => {
    const d = new KeyDispatcher()
    const calls: string[] = []
    d.register({ keys: ['q'], scope: 'a', description: 'a', handler: () => void calls.push('a') })
    d.register({ keys: ['q'], scope: 'b', description: 'b', handler: () => void calls.push('b') })
    d.activate('a', LEVEL.overlay)
    d.activate('b', LEVEL.overlay)
    d.handle(ev('q'))
    expect(calls).toEqual(['b'])
  })

  it('skips bindings while typing in inputs, except inInput ones', () => {
    const d = new KeyDispatcher()
    const j = vi.fn()
    const k = vi.fn()
    d.register({ keys: ['j'], scope: 'pane', description: 'down', handler: j })
    d.register({ keys: ['ctrl+k'], scope: 'pane', description: 'cmd', inInput: true, handler: k })
    d.activate('pane', LEVEL.pane)
    const input = document.createElement('input')
    document.body.appendChild(input)
    expect(d.handle(ev('j', { target: input }))).toBe(false)
    expect(d.handle(ev('k', { ctrlKey: true, target: input }))).toBe(true)
    const term = document.createElement('div')
    term.className = 'xterm'
    const inner = document.createElement('textarea')
    term.appendChild(inner)
    expect(d.handle(ev('j', { target: term }))).toBe(false)
    expect(j).not.toHaveBeenCalled()
    expect(k).toHaveBeenCalledTimes(1)
  })

  it('in a terminal or the editor, only inEditor bindings run; ctrl+k stays the shell\'s', () => {
    const d = new KeyDispatcher()
    const field = vi.fn()
    const editor = vi.fn()
    d.register({ keys: ['ctrl+k'], scope: 'pane', description: 'cmd', inInput: true, handler: field })
    d.register({ keys: ['ctrl+shift+k'], scope: 'pane', description: 'cmd', inEditor: true, handler: editor })
    d.activate('pane', LEVEL.pane)
    const term = document.createElement('div')
    term.className = 'xterm'
    const ta = document.createElement('textarea')
    term.appendChild(ta)
    document.body.appendChild(term)
    expect(d.handle(ev('k', { ctrlKey: true, code: 'KeyK', target: ta }))).toBe(false)
    expect(d.handle(ev('K', { ctrlKey: true, shiftKey: true, code: 'KeyK', target: ta }))).toBe(true)
    // inEditor bindings also run in plain fields.
    const input = document.createElement('input')
    document.body.appendChild(input)
    expect(d.handle(ev('K', { ctrlKey: true, shiftKey: true, code: 'KeyK', target: input }))).toBe(true)
    expect(field).not.toHaveBeenCalled()
    expect(editor).toHaveBeenCalledTimes(2)
  })

  it('an Alt key that types a character is the character while typing, a shortcut elsewhere', () => {
    const d = new KeyDispatcher()
    const tab = vi.fn()
    d.register({ keys: ['alt+5', 'alt+t'], scope: 'global', description: 'tab', inInput: true, handler: tab })
    d.activate('global', LEVEL.global)
    const input = document.createElement('input')
    document.body.appendChild(input)
    // macOS French layout: ⌥5 types `{`.
    expect(d.handle(ev('{', { altKey: true, code: 'Digit5', target: input }))).toBe(false)
    expect(d.handle(ev('{', { altKey: true, code: 'Digit5' }))).toBe(true)
    // Linux: Alt+T reports `t`, no character typed.
    expect(d.handle(ev('t', { altKey: true, code: 'KeyT', target: input }))).toBe(true)
    expect(tab).toHaveBeenCalledTimes(2)
  })

  it('lists help entries of active scopes, deepest first, skipping hidden ones', () => {
    const d = new KeyDispatcher()
    d.register({ keys: ['?'], scope: 'global', description: 'Help', group: 'Global', handler: () => {} })
    d.register({ keys: ['y'], scope: 'pane', description: 'View YAML', group: 'Actions', handler: () => {} })
    d.register({ keys: ['x'], scope: 'pane', description: 'secret', hidden: true, handler: () => {} })
    d.register({ keys: ['z'], scope: 'inactive', description: 'nope', handler: () => {} })
    d.activate('global', LEVEL.global)
    d.activate('pane', LEVEL.pane)
    d.activate('overlay:help', LEVEL.overlay, true)
    const entries = d.helpEntries('overlay:help')
    expect(entries.map((e) => e.description)).toEqual(['View YAML', 'Help'])
  })
})
