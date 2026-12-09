import type { BindingSpec } from '@/keys/keys'
import type { KeyEventLike } from '@/keys/dispatcher'
import { tabActions, useTabs } from '@/store/tabs'
import { ui } from '@/store/ui'
import type { PaletteItem } from '@/features/command-bar/rank'
import { closeTabWithConfirm } from '@/features/tabs/tabCommands'
import { openProblems, toggleProblems } from '@/features/problems/problems'
import { openTimeline, toggleTimeline } from '@/features/timeline/timeline'
import { openPortForwards } from '@/features/portforward/portforward'

/**
 * An App Command (GLOSSARY.md): something the app does wherever you are, reached by a global key,
 * by the Command Bar, or both. One definition gives both, so a key hint is always a real key.
 * Not to be confused with a Command (a custom command run on a resource, US-7.8).
 */
export interface AppCommand {
  id: string
  /** Title in the Command Bar, and the key's description in the `?` help unless `keyLabel` says otherwise. */
  label: string
  keyLabel?: string
  /** Global keys. */
  keys?: string[]
  /** Keys that also work while typing in an input (a subset of `keys`, or extra hidden ones). */
  inputKeys?: string[]
  /** Help group of the keys. */
  group?: 'Global' | 'Tabs'
  /** Hint for a command whose key lives elsewhere (a Tab or Pane key such as `n`, `Esc`), or a `:` command. */
  hint?: string
  /** Exact Command Bar entries that rank this command first (`timeline`, `tl`, `theme dark`). */
  aliases?: string[]
  keywords?: string[]
  /** What the Command Bar entry does; `tabId` is the active Tab. Absent: key only. */
  run?: (tabId: string) => void
  /** What the key does, when it differs from `run` (Problems' `!` toggles; the entry only opens). */
  onKey?: (tabId: string | undefined, e: KeyEventLike) => void
}

const active = () => useTabs.getState().activeId ?? undefined
const withTab = (f: (id: string) => void) => (id: string | undefined) => {
  if (id) f(id)
}

export const APP_COMMANDS: AppCommand[] = [
  { id: 'command-bar', label: 'Command Bar', keys: ['ctrl+k', 'meta+k'], inputKeys: ['ctrl+k', 'meta+k'], onKey: () => ui.open({ type: 'command' }) },
  { id: 'command-bar-k9s', label: 'Command Bar (k9s style)', keys: [':'], onKey: () => ui.open({ type: 'command' }) },
  { id: 'help', label: 'Keyboard shortcuts', keys: ['?'], keywords: ['help', 'keys', '?'], run: () => ui.open({ type: 'help' }) },
  {
    id: 'history',
    label: 'Page history: search and reopen a page',
    keys: ['H', 'alt+h'],
    inputKeys: ['alt+h'],
    aliases: ['history', 'hist'],
    keywords: ['history', 'recent pages', 'visited'],
    run: () => ui.open({ type: 'history' }),
  },
  {
    id: 'problems',
    label: 'Problems: what is broken right now',
    keyLabel: 'Problems view (again: back)',
    keys: ['!'],
    aliases: ['problems', 'problem'],
    keywords: ['problems', 'issues', 'errors', 'broken', 'health'],
    run: openProblems,
    onKey: withTab(toggleProblems),
  },
  {
    id: 'timeline',
    label: 'Timeline: events of the last hour on a time axis',
    keyLabel: 'Timeline view (again: back)',
    keys: ['T'],
    aliases: ['timeline', 'tl'],
    keywords: ['timeline', 'tl', 'events timeline', 'what happened', 'history of events', 'incident'],
    run: openTimeline,
    onKey: withTab(toggleTimeline),
  },
  {
    id: 'portforwards',
    label: 'Port-forwards: list, open, stop',
    hint: ':pf',
    aliases: ['pf', 'portforward', 'portforwards', 'port-forward', 'port-forwards'],
    keywords: ['pf', 'portforwards', 'port-forwards', 'port forward', 'tunnels'],
    run: openPortForwards,
  },
  { id: 'new-tab', label: 'New Tab', group: 'Tabs', keys: ['alt+t'], inputKeys: ['alt+t'], keywords: ['tab new', 'open tab'], run: () => ui.open({ type: 'context', mode: 'new-tab' }) },
  { id: 'close-tab', label: 'Close Tab', group: 'Tabs', keys: ['alt+w'], inputKeys: ['alt+w'], keywords: ['tab close'], run: closeTabWithConfirm },
  { id: 'next-tab', label: 'Next Tab', group: 'Tabs', keys: ['alt+arrowright'], inputKeys: ['alt+arrowright'], onKey: () => tabActions.cycle(1) },
  { id: 'prev-tab', label: 'Previous Tab', group: 'Tabs', keys: ['alt+arrowleft'], inputKeys: ['alt+arrowleft'], onKey: () => tabActions.cycle(-1) },
  {
    id: 'tab-n',
    label: 'Switch to Tab 1…9',
    group: 'Tabs',
    keys: ['alt+1', 'alt+2', 'alt+3', 'alt+4', 'alt+5', 'alt+6', 'alt+7', 'alt+8', 'alt+9'],
    inputKeys: ['alt+1', 'alt+2', 'alt+3', 'alt+4', 'alt+5', 'alt+6', 'alt+7', 'alt+8', 'alt+9'],
    onKey: (_, e) => {
      const d = (e.code ?? '').replace('Digit', '') || e.key
      tabActions.activateIndex(Number(d) - 1)
    },
  },
  // Palette entries whose keys belong to a Tab (TabView) rather than the app.
  { id: 'namespace', label: 'Namespace picker', hint: 'n', keywords: ['ns', 'scope'], run: () => ui.open({ type: 'namespaces' }) },
  { id: 'back', label: 'Back', hint: 'Esc', keywords: ['back'], run: (id) => tabActions.back(id) },
  { id: 'context', label: 'Switch Context of this Tab', keywords: ['ctx', 'cluster'], run: () => ui.open({ type: 'context', mode: 'switch' }) },
  {
    id: 'fleet',
    label: 'Show several Contexts in this Tab (fleet)…',
    hint: ':fleet',
    keywords: ['fleet', 'multi context', 'contexts together'],
    run: () => ui.open({ type: 'context', mode: 'switch' }),
  },
  { id: 'theme', label: 'Toggle theme (system → light → dark)', keywords: ['theme', 'dark', 'light'], run: () => ui.cycleTheme() },
  { id: 'theme-dark', label: 'Theme: dark', aliases: ['theme dark'], keywords: ['theme dark'], run: () => ui.setTheme('dark') },
  { id: 'theme-light', label: 'Theme: light', aliases: ['theme light'], keywords: ['theme light'], run: () => ui.setTheme('light') },
  { id: 'theme-system', label: 'Theme: follow system', aliases: ['theme system'], keywords: ['theme system'], run: () => ui.setTheme('system') },
]

const MOD: Record<string, string> = { ctrl: 'Ctrl', meta: '⌘', alt: 'Alt', shift: 'Shift' }

/** How a key is written in hints: `alt+t` → `Alt T`, `!` → `!`, `T` → `T`. */
export function keyLabel(key: string): string {
  return key
    .split('+')
    .map((p) => MOD[p] ?? (p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1)))
    .join(' ')
}

/** The global key bindings (App's `global` scope). */
export function appKeyBindings(commands: AppCommand[] = APP_COMMANDS): BindingSpec[] {
  const out: BindingSpec[] = []
  for (const c of commands) {
    if (!c.keys?.length) continue
    const handler = (e: KeyEventLike) => {
      if (c.onKey) c.onKey(active(), e)
      else {
        const id = active()
        if (id) c.run?.(id)
      }
    }
    const inInput = !!c.inputKeys && c.inputKeys.length === c.keys.length && c.inputKeys.every((k) => c.keys!.includes(k))
    out.push({ keys: c.keys, description: c.keyLabel ?? c.label, group: c.group ?? 'Global', inInput, handler })
    // Some keys also work while typing; bound again, hidden from the help.
    if (c.inputKeys && !inInput) out.push({ keys: c.inputKeys, description: c.keyLabel ?? c.label, group: c.group ?? 'Global', inInput: true, hidden: true, handler })
  }
  return out
}

function normalize(q: string): string {
  return q.trim().replace(/^:/, '').toLowerCase().replace(/\s+/g, ' ')
}

/** The Command Bar's App Command entries for the active Tab; an exact alias ranks first. */
export function appPaletteItems(tabId: string, query: string, commands: AppCommand[] = APP_COMMANDS): PaletteItem[] {
  const q = normalize(query)
  return commands
    .filter((c) => c.run)
    .map((c) => ({
      id: `cmd:${c.id}`,
      group: 'Commands' as const,
      title: c.label,
      keywords: c.keywords ?? [],
      hint: c.keys?.length ? keyLabel(c.keys[0]) : c.hint,
      boost: c.aliases?.includes(q) ? 5000 : 0,
      run: () => c.run!(tabId),
    }))
}
