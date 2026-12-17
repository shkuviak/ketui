/**
 * Scoped keyboard dispatcher (technical-specs §8.5).
 *
 * - Bindings belong to a scope ("global", "tab", "pane:…", "overlay:…").
 * - A scope is active while some component activates it. Active scopes are
 *   ordered by `level`, then activation order; the deepest one wins.
 * - A `modal` scope blocks every scope below it (dialogs, overlays).
 * - While focus is in a text field, only bindings marked `inInput` run. In a terminal (xterm) or
 *   the YAML editor (Monaco), which use most keys themselves (a shell's Ctrl+K, Alt+T, Alt+←…),
 *   only bindings marked `inEditor` run.
 * - While typing, an Alt key that types a character (macOS ⌥5 = `[` on a French layout) is the
 *   character, never a shortcut.
 */

export interface KeyEventLike {
  key: string
  code?: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
  target?: EventTarget | null
  repeat?: boolean
}

export interface Binding {
  /** One or more key combos, e.g. ["ctrl+k", "meta+k"], ["j", "ArrowDown"]. */
  keys: string[]
  scope: string
  description: string
  /** Help overlay group, e.g. "Navigation", "Actions". */
  group?: string
  /** Run even while focus is in a text field. */
  inInput?: boolean
  /** Run even in a terminal or the YAML editor (implies `inInput`). */
  inEditor?: boolean
  /** Hide from the help overlay (aliases). */
  hidden?: boolean
  /** Return false to let the event fall through to lower scopes. */
  handler: (e: KeyEventLike) => boolean | void
}

export interface ScopeInfo {
  id: string
  level: number
  modal: boolean
  seq: number
}

export const LEVEL = { global: 0, tab: 10, pane: 20, panel: 30, overlay: 100 } as const

const NAMED: Record<string, string> = {
  esc: 'escape',
  return: 'enter',
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
  del: 'delete',
  space: ' ',
}

/** Canonical form of a binding string: modifiers sorted, key lowercased if named. */
export function normalizeCombo(combo: string): string {
  if (combo === '+' || combo === ' ') return combo
  const parts = combo.split('+')
  let key = parts.pop() ?? ''
  if (key === '' && combo.endsWith('+')) key = '+'
  const mods = new Set(parts.map((p) => p.toLowerCase()))
  if (key.length > 1) {
    key = key.toLowerCase()
    key = NAMED[key] ?? key
  } else if (mods.has('ctrl') || mods.has('alt') || mods.has('meta')) {
    // Modifier combos are matched case-insensitively ("ctrl+K" == "ctrl+k"); write shift+ explicitly.
    key = key.toLowerCase()
  }
  const order = ['ctrl', 'alt', 'shift', 'meta']
  return [...order.filter((m) => mods.has(m)), key].join('+')
}

/** Turns a keyboard event into the canonical combo string. */
export function eventCombo(e: KeyEventLike): string {
  // The Tab key by its physical code: with Shift, GTK sends the ISO_Left_Tab keysym, which
  // WebKitGTK (the Linux desktop app) may not report as "Tab".
  let key = e.code === 'Tab' ? 'Tab' : e.key
  const named = key.length > 1
  // Alt combos produce special characters on macOS (Alt+T = †): use the physical key.
  if ((e.altKey || e.ctrlKey || e.metaKey) && e.code) {
    if (e.code.startsWith('Key')) key = e.code.slice(3).toLowerCase()
    else if (e.code.startsWith('Digit')) key = e.code.slice(5)
  }
  const mods: string[] = []
  if (e.ctrlKey) mods.push('ctrl')
  if (e.altKey) mods.push('alt')
  // Shift is implied by the character for printable keys ("G", "?", ":").
  if (e.shiftKey && (named || e.ctrlKey || e.altKey || e.metaKey)) mods.push('shift')
  if (e.metaKey) mods.push('meta')
  if (named) key = NAMED[key.toLowerCase()] ?? key.toLowerCase()
  else if (mods.length) key = key.toLowerCase()
  return [...mods, key].join('+')
}

export function isEditableTarget(t: EventTarget | null | undefined): boolean {
  if (!t || typeof (t as Element).closest !== 'function') return false
  const el = t as HTMLElement
  if (el.isContentEditable) return true
  const tag = el.tagName
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type
    return !['checkbox', 'radio', 'button', 'submit'].includes(type)
  }
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  return !!el.closest('.monaco-editor, .xterm, [data-keys-passthrough]')
}

/** The target is a terminal or the code editor, which take most keys for themselves. */
export function isEditorTarget(t: EventTarget | null | undefined): boolean {
  if (!t || typeof (t as Element).closest !== 'function') return false
  return !!(t as Element).closest('.monaco-editor, .xterm')
}

/** An Alt key that types a character: `e.key` is printable and not the key's own letter or digit. */
export function altTypesCharacter(e: KeyEventLike): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.key.length !== 1) return false
  const own = e.code?.startsWith('Key') ? e.code.slice(3).toLowerCase() : e.code?.startsWith('Digit') ? e.code.slice(5) : undefined
  return e.key.toLowerCase() !== own
}

export class KeyDispatcher {
  private bindings = new Set<Binding>()
  private scopes = new Map<string, ScopeInfo>()
  private seq = 0
  private listeners = new Set<() => void>()

  register(b: Binding): () => void {
    const nb = { ...b, keys: b.keys.map(normalizeCombo) }
    this.bindings.add(nb)
    this.emit()
    return () => {
      this.bindings.delete(nb)
      this.emit()
    }
  }

  activate(id: string, level: number, modal = false): () => void {
    const info: ScopeInfo = { id, level, modal, seq: ++this.seq }
    this.scopes.set(id, info)
    this.emit()
    return () => {
      if (this.scopes.get(id) === info) {
        this.scopes.delete(id)
        this.emit()
      }
    }
  }

  isActive(id: string) {
    return this.scopes.has(id)
  }

  /** Active scopes, deepest first, cut below the first modal scope. */
  activeScopes(exclude?: string): ScopeInfo[] {
    const sorted = [...this.scopes.values()].filter((s) => s.id !== exclude).sort((a, b) => b.level - a.level || b.seq - a.seq)
    const out: ScopeInfo[] = []
    for (const s of sorted) {
      out.push(s)
      if (s.modal) break
    }
    return out
  }

  /** Dispatches an event. Returns true when a binding handled it. */
  handle(e: KeyEventLike): boolean {
    const combo = eventCombo(e)
    const inInput = isEditableTarget(e.target)
    const inEditor = inInput && isEditorTarget(e.target)
    if (inInput && altTypesCharacter(e)) return false
    for (const scope of this.activeScopes()) {
      // Later registrations win inside one scope.
      const candidates = [...this.bindings].filter((b) => b.scope === scope.id && b.keys.includes(combo)).reverse()
      for (const b of candidates) {
        if (inEditor ? !b.inEditor : inInput && !b.inInput && !b.inEditor) continue
        if (b.handler(e) !== false) return true
      }
    }
    return false
  }

  /** Bindings of the active scopes, for the help overlay (deepest scope first). */
  helpEntries(exclude?: string): Array<{ scope: string; group: string; keys: string[]; description: string }> {
    const seen = new Set<string>()
    const out: Array<{ scope: string; group: string; keys: string[]; description: string }> = []
    for (const scope of this.activeScopes(exclude)) {
      for (const b of this.bindings) {
        if (b.scope !== scope.id || b.hidden) continue
        const sig = `${b.keys.join(',')}`
        if (seen.has(sig)) continue
        seen.add(sig)
        out.push({ scope: scope.id, group: b.group ?? 'General', keys: b.keys, description: b.description })
      }
    }
    return out
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit() {
    for (const l of this.listeners) l()
  }
}

/** Pretty label for a combo, e.g. "ctrl+k" → "Ctrl K", "arrowup" → "↑". */
export function comboLabel(combo: string, mac = false): string[] {
  const sym: Record<string, string> = {
    ctrl: mac ? '⌃' : 'Ctrl',
    alt: mac ? '⌥' : 'Alt',
    shift: mac ? '⇧' : 'Shift',
    meta: mac ? '⌘' : 'Meta',
    arrowup: '↑',
    arrowdown: '↓',
    arrowleft: '←',
    arrowright: '→',
    enter: '↵',
    escape: 'Esc',
    backspace: '⌫',
    tab: 'Tab',
    ' ': 'Space',
    pageup: 'PgUp',
    pagedown: 'PgDn',
    home: 'Home',
    end: 'End',
  }
  if (combo === '+') return ['+']
  const parts = combo.split('+')
  const hasMod = parts.length > 1
  return parts.map((p) => {
    if (sym[p]) return sym[p]
    if (p.length !== 1) return p
    if (hasMod) return p.toUpperCase()
    return /[A-Z]/.test(p) ? `${sym.shift} ${p}` : p
  })
}
