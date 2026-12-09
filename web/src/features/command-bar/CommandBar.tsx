import { useEffect, useMemo, useRef, useState } from 'react'
import { Command } from 'cmdk'
import { Box, Command as CommandIcon, CornerDownLeft, Globe, LayoutPanelLeft, Layers, Server, ShieldAlert, TerminalSquare } from 'lucide-react'
import { toast } from 'sonner'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { Dialog } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { findSummaryInFeeds } from '@/store/feed'
import { loadNamespaces, useCluster } from '@/store/cluster'
import { activeTab, tabActions, tabContextLabel, tabContexts, useActiveTab, type Tab } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { kindLabel, summaryKey, toKindId } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { HealthDot } from '@/components/HealthDot'
import { healthName } from '@/lib/k8s'
import { selectInTab, selFromSummary } from '@/features/actions/navigate'
import { actionsFor, runAction, type ActionId } from '@/features/actions/actions'
import { openContextTab, closeTabWithConfirm } from '@/features/tabs/tabCommands'
import { parseCommand, rankItems, touchRecent, type PaletteItem, type Recents } from './rank'
import { openProblems } from '@/features/problems/problems'
import { openPortForwards } from '@/features/portforward/portforward'
import { openTimeline } from '@/features/timeline/timeline'
import { findProblemSummary } from '@/features/problems/store'
import { layoutPaletteItems } from '@/features/layout/menu'
import { commandsFor, useCommands } from '@/store/commands'
import { requestRun } from '@/features/commands/run'

const RECENT_KEY = 'ketui.recent'
function loadRecents(): Recents {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '{}') as Recents
  } catch {
    return {}
  }
}
function saveRecents(r: Recents) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(r))
  } catch {
    /* ignore */
  }
}

const SEARCH_DEBOUNCE_MS = 150
const SEARCH_LIMIT = 50

/**
 * Resource-name search for the Command Bar: debounced `ResourceService.Search` over the Backend's
 * warm cache, in the Tab's Namespace Scope, in each of its Contexts (a fleet Tab searches all its
 * members; a Context that fails just adds nothing).
 */
function useResourceSearch(tab: Tab | undefined, open: boolean, query: string): Summary[] {
  const [results, setResults] = useState<Summary[]>([])
  const contextsKey = tab ? tabContexts(tab).join('\n') : ''
  const namespaces = tab?.namespaces
  useEffect(() => {
    if (!open || !contextsKey || !query) {
      setResults([])
      return
    }
    const ac = new AbortController()
    const timer = setTimeout(() => {
      const searches = contextsKey.split('\n').map((context) =>
        api()
          .resources.search({ context, namespaces, query, limit: SEARCH_LIMIT }, { signal: ac.signal })
          .then((res) => res.summaries)
          .catch(() => [] as Summary[]),
      )
      void Promise.all(searches).then((lists) => {
        if (!ac.signal.aborted) setResults(lists.flat())
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      ac.abort()
    }
  }, [open, contextsKey, namespaces, query])
  return results
}

const EMPTY_KINDS: import('@/gen/ketui/v1/types_pb').Kind[] = []

function runOnSelection(id: ActionId) {
  const tab = activeTab()
  if (!tab) return
  const sel = tab.selection[tab.focus] ?? tab.selection.primary
  const s = findSummaryInFeeds(sel) ?? findProblemSummary(sel)
  if (!s) {
    toast.message('Nothing selected')
    return
  }
  runAction(id, tab, s)
}

async function setProtection(context: string, on: boolean, readOnly: boolean) {
  try {
    await api().contexts.setProtection({ context, protected: on, readOnly })
    toast.success(on ? `${context} is now protected${readOnly ? ' (read-only)' : ''}` : `${context} is no longer protected`)
  } catch (e) {
    toast.error('Could not change protection', { description: errorMessage(e) })
  }
}

export function CommandBar() {
  const overlay = useUi((s) => s.overlay)
  const open = overlay?.type === 'command'
  const tab = useActiveTab()
  const [query, setQuery] = useState('')
  const [recents, setRecents] = useState<Recents>(loadRecents)
  const kinds = useCluster((s) => (tab ? (s.kinds[tab.context] ?? EMPTY_KINDS) : EMPTY_KINDS))
  const contexts = useCluster((s) => s.contexts)
  const commands = useCommands((s) => s.commands)
  const namespaces = useCluster((s) => (tab ? s.namespaces[tab.context] : undefined))

  // Keyed on the overlay object, not just `open`: an item can close the bar and reopen it with a
  // new `initial` in the same tick (e.g. "Save as new preset…" → `layout save-as `), and that
  // must reset the query too.
  const commandOverlay = overlay?.type === 'command' ? overlay : null
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (commandOverlay) {
      setQuery(commandOverlay.initial ?? '')
      // Reopened in place: the dialog's autofocus doesn't run again, so focus (caret at end) here.
      requestAnimationFrame(() => {
        const el = inputRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      })
      if (tab) void loadNamespaces(tab.context)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commandOverlay])

  const parsed = useMemo(() => parseCommand(query, kinds), [query, kinds])
  const searchQuery = query.trim().replace(/^:/, '')
  const found = useResourceSearch(tab, open, searchQuery.length >= 2 && parsed.type === 'none' ? searchQuery : '')

  const items = useMemo<PaletteItem[]>(() => {
    if (!open || !tab) return []
    const out: PaletteItem[] = []
    const ctx = tab.context
    // Kinds
    for (const k of kinds) {
      if (!k.verbs.includes('list')) continue
      out.push({
        id: `kind:${k.group}/${k.kind}`,
        group: 'Kinds',
        title: kindLabel(k),
        subtitle: k.group || 'core',
        keywords: [k.resource, k.kind, ...k.shortNames],
        hint: k.shortNames[0] ? `:${k.shortNames[0]}` : undefined,
        run: () => tabActions.setPrimaryKind(tab.id, toKindId(k), { pushHistory: true }),
      })
    }
    // k9s `:kind ns`
    if (parsed.type === 'kind' && parsed.namespace) {
      const k = parsed.kind
      const ns = parsed.namespace
      out.push({
        id: `kindns:${k.group}/${k.kind}:${ns}`,
        group: 'Kinds',
        title: `${kindLabel(k)} in ${ns}`,
        subtitle: 'switch kind and namespace',
        keywords: [query.replace(/^:/, '')],
        boost: 5000,
        run: () => tabActions.setPrimaryKind(tab.id, toKindId(k), { pushHistory: true, namespaces: ns === 'all' || ns === '-A' ? [] : [ns] }),
      })
    }
    // Contexts
    const ctxQuery = parsed.type === 'context' ? parsed.query : null
    for (const c of contexts) {
      out.push({
        id: `ctx:${c.name}`,
        group: 'Contexts',
        title: c.name,
        subtitle: [c.protected ? (c.readOnly ? 'protected · read-only' : 'protected') : '', c.cluster].filter(Boolean).join(' · '),
        keywords: [`ctx ${c.name}`, `context ${c.name}`],
        boost: ctxQuery !== null ? (ctxQuery ? (c.name.includes(ctxQuery) ? 3000 : -1e6) : 2000) : 0,
        run: () => openContextTab(c.name),
      })
    }
    // Namespaces
    for (const ns of namespaces ?? []) {
      out.push({
        id: `ns:${ctx}:${ns}`,
        group: 'Namespaces',
        title: ns,
        subtitle: 'set Namespace Scope',
        keywords: [`ns ${ns}`, `namespace ${ns}`],
        boost: parsed.type === 'namespace' && parsed.namespace === ns ? 5000 : 0,
        run: () => tabActions.setNamespaces(tab.id, [ns]),
      })
    }
    out.push({ id: 'ns:all', group: 'Namespaces', title: 'All namespaces', keywords: ['ns all', '-A', 'all namespaces'], run: () => tabActions.setNamespaces(tab.id, []) })
    // Commands
    const cmd = (id: string, title: string, run: () => void, keywords: string[] = [], hint?: string, boost?: number): PaletteItem => ({ id: `cmd:${id}`, group: 'Commands', title, run, keywords, hint, boost })
    out.push(
      cmd('new-tab', 'New Tab', () => ui.open({ type: 'context', mode: 'new-tab' }), ['tab new', 'open tab'], 'Alt T'),
      cmd('close-tab', 'Close Tab', () => closeTabWithConfirm(tab.id), ['tab close'], 'Alt W'),
      cmd('namespace', 'Namespace picker', () => ui.open({ type: 'namespaces' }), ['ns', 'scope'], 'n'),
      cmd('context', 'Switch Context of this Tab', () => ui.open({ type: 'context', mode: 'switch' }), ['ctx', 'cluster']),
      cmd('fleet', 'Show several Contexts in this Tab (fleet)…', () => ui.open({ type: 'context', mode: 'switch' }), ['fleet', 'multi context', 'contexts together'], ':fleet'),
      cmd('help', 'Keyboard shortcuts', () => ui.open({ type: 'help' }), ['help', 'keys', '?'], '?'),
      cmd('theme', 'Toggle theme (system → light → dark)', () => ui.cycleTheme(), ['theme', 'dark', 'light']),
      cmd('theme-dark', 'Theme: dark', () => ui.setTheme('dark'), ['theme dark'], undefined, parsed.type === 'theme' && parsed.theme === 'dark' ? 5000 : 0),
      cmd('theme-light', 'Theme: light', () => ui.setTheme('light'), ['theme light'], undefined, parsed.type === 'theme' && parsed.theme === 'light' ? 5000 : 0),
      cmd('theme-system', 'Theme: follow system', () => ui.setTheme('system'), ['theme system'], undefined, parsed.type === 'theme' && parsed.theme === 'system' ? 5000 : 0),
      cmd('back', 'Back', () => tabActions.back(tab.id), ['back'], 'Esc'),
      cmd('history', 'Page history: search and reopen a page', () => ui.open({ type: 'history' }), ['history', 'recent pages', 'visited'], 'H', /^(history|hist)$/i.test(query.trim().replace(/^:/, '')) ? 5000 : 0),
      cmd('problems', 'Problems: what is broken right now', () => openProblems(tab.id), ['problems', 'issues', 'errors', 'broken', 'health'], '!', /^problems?$/i.test(query.trim().replace(/^:/, '')) ? 5000 : 0),
      cmd(
        'timeline',
        'Timeline: events of the last hour on a time axis',
        () => openTimeline(tab.id),
        ['timeline', 'tl', 'events timeline', 'what happened', 'history of events', 'incident'],
        'T',
        /^(timeline|tl)$/i.test(query.trim().replace(/^:/, '')) ? 5000 : 0,
      ),
      cmd(
        'portforwards',
        'Port-forwards: list, open, stop',
        () => openPortForwards(tab.id),
        ['pf', 'portforwards', 'port-forwards', 'port forward', 'tunnels'],
        ':pf',
        /^(pf|port-?forwards?)$/i.test(query.trim().replace(/^:/, '')) ? 5000 : 0,
      ),
    )
    // Actions on the selected resource: only those that apply to its kind (and not mutations in a read-only Context).
    const sel = tab.selection[tab.focus] ?? tab.selection.primary
    const readOnly = !!contexts.find((c) => c.name === (sel?.context ?? ctx))?.readOnly
    for (const a of actionsFor(sel?.kind, readOnly)) {
      out.push(cmd(`action:${a.id}`, `${a.label} (selection)`, () => runOnSelection(a.id), [a.id, a.label.toLowerCase()], a.keys[0]))
    }
    // Custom commands on the selected resource (US-7.8).
    for (const c of commandsFor(commands, sel?.kind, readOnly)) {
      if (!sel || !c.available) continue
      out.push(cmd(`run:${c.id}`, `${c.label} ${sel.name}`, () => requestRun(tab.id, c, [sel]), [c.id, c.label.toLowerCase(), `run ${c.label.toLowerCase()}`, c.command], c.key ? `. ${c.key}` : '.'))
    }
    const prot = contexts.find((c) => c.name === ctx)
    out.push(
      cmd('protect', `Protect ${ctx}`, () => void setProtection(ctx, true, !!prot?.readOnly), ['protect'], ':protect', parsed.type === 'protect' && parsed.on && !parsed.readOnly ? 5000 : 0),
      cmd('protect-ro', `Make ${ctx} read-only`, () => void setProtection(ctx, true, true), ['protect read-only', 'readonly'], undefined, parsed.type === 'protect' && parsed.on && parsed.readOnly ? 5000 : 0),
      cmd('unprotect', `Unprotect ${ctx}`, () => void setProtection(ctx, false, false), ['unprotect'], ':unprotect', parsed.type === 'protect' && !parsed.on ? 5000 : 0),
    )
    if (parsed.type === 'rename') {
      out.push(cmd('rename-now', `Rename Tab to “${parsed.name}”`, () => tabActions.rename(tab.id, parsed.name), [query.replace(/^:/, '')], undefined, 6000))
    } else {
      out.push(cmd('rename', 'Rename Tab…', () => ui.open({ type: 'command', initial: 'rename ' }), ['rename']))
    }
    // Layout menu (user-specs §16.4)
    out.push(...layoutPaletteItems(tab, parsed.type === 'layout' ? parsed.arg : null))
    // Resources (only when searching, to keep the empty state calm)
    const members = tabContexts(tab)
    for (const s of found) {
      if (!s.ref || !members.includes(s.ref.context)) continue
      out.push({
        id: `res:${summaryKey(s)}`,
        group: 'Resources',
        title: s.ref.name,
        subtitle: `${s.ref.kind?.kind}${s.ref.namespace ? ` · ${s.ref.namespace}` : ''}${tab.fleet ? ` · ${s.ref.context}` : ''}`,
        keywords: [`${s.ref.namespace}/${s.ref.name}`],
        run: () => selectInTab(tab.id, selFromSummary(s)),
      })
    }
    return out
  }, [open, tab, kinds, contexts, namespaces, parsed, query, found, commands])

  const ranked = useMemo(() => {
    const q = query.trim().replace(/^:/, '')
    const pool = parsed.type === 'context' ? items.filter((i) => i.group === 'Contexts') : parsed.type === 'layout' ? items.filter((i) => i.group === 'Layout') : items
    return rankItems(pool, parsed.type === 'context' || (parsed.type === 'layout' && !parsed.arg) ? '' : q, recents).filter((r) => r.score > -1e5)
  }, [items, query, parsed, recents])

  const run = (item: PaletteItem) => {
    const next = touchRecent(recents, item.id)
    setRecents(next)
    saveRecents(next)
    ui.close()
    item.run()
  }

  const resourceById = useMemo(() => {
    const m = new Map<string, Summary>()
    for (const s of found) if (s.ref) m.set(`res:${summaryKey(s)}`, s)
    return m
  }, [found])

  // Group in display order, keeping rank order within groups; with an empty query show recents first.
  const groups = useMemo(() => {
    const order = query.trim() ? ['Best match', 'Layout', 'Kinds', 'Resources', 'Commands', 'Contexts', 'Namespaces'] : ['Recent', 'Kinds', 'Commands', 'Layout', 'Contexts', 'Namespaces']
    const g = new Map<string, PaletteItem[]>()
    ranked.forEach((r, i) => {
      let name: string = r.item.group
      if (!query.trim() && recents[r.item.id]) name = 'Recent'
      if (query.trim() && i === 0 && parsed.type !== 'layout') name = 'Best match'
      if (!g.has(name)) g.set(name, [])
      g.get(name)!.push(r.item)
    })
    return order.filter((n) => g.has(n)).map((n) => ({ name: n, items: g.get(n)!.slice(0, n === 'Kinds' && !query.trim() ? 12 : 30) }))
  }, [ranked, query, recents, parsed.type])

  const icon = (it: PaletteItem) => {
    const s = resourceById.get(it.id)
    if (s) return <HealthDot health={healthName(s.health)} />
    switch (it.group) {
      case 'Kinds':
        return <Layers />
      case 'Contexts':
        return contexts.find((c) => `ctx:${c.name}` === it.id)?.protected ? <ShieldAlert className="text-protected" /> : <Server />
      case 'Namespaces':
        return <Globe />
      case 'Layout':
        return <LayoutPanelLeft />
      case 'Commands':
        return it.id.startsWith('cmd:action:') ? <TerminalSquare /> : <CommandIcon />
      default:
        return <Box />
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && ui.close()} scope="overlay:command" top label="Command Bar" className="w-[min(640px,calc(100vw-32px))]">
      <Command shouldFilter={false} loop className="flex max-h-[min(520px,70vh)] flex-col" label="Command Bar">
        <div className="flex items-center gap-2 border-b border-border px-3.5">
          <span className="mono text-sm text-fg-subtle">:</span>
          <Command.Input
            ref={inputRef}
            data-autofocus
            value={query}
            onValueChange={setQuery}
            placeholder="Kinds, resources, commands, contexts…  (try “deploy payments”, “ctx prod”)"
            className="h-11 flex-1 bg-transparent text-[13.5px] text-fg outline-none placeholder:text-fg-subtle"
          />
          {tab && <span className="mono shrink-0 rounded bg-bg-muted px-1.5 py-0.5 text-2xs text-fg-muted">{tabContextLabel(tab)}</span>}
        </div>
        <Command.List className="min-h-0 flex-1 overflow-y-auto p-1.5 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-fg-subtle [&_[cmdk-group-heading]]:uppercase">
          <Command.Empty className="px-3 py-8 text-center text-sm text-fg-muted">No matches</Command.Empty>
          {groups.map((g) => (
            <Command.Group key={g.name} heading={g.name}>
              {g.items.map((it) => (
                <Command.Item
                  key={it.id}
                  value={it.id}
                  onSelect={() => run(it)}
                  className={cn(
                    'group flex h-8 cursor-default items-center gap-2.5 rounded-md px-2 text-sm text-fg data-[selected=true]:bg-bg-muted [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-fg-subtle',
                  )}
                >
                  <span className="flex w-4 justify-center">{icon(it)}</span>
                  <span className={cn('truncate', (it.group === 'Resources' || it.group === 'Namespaces' || it.group === 'Contexts') && 'mono text-[12.5px]')}>{it.title}</span>
                  {it.subtitle && <span className="truncate text-xs text-fg-subtle">{it.subtitle}</span>}
                  <span className="flex-1" />
                  {it.hint && <span className="mono shrink-0 text-2xs text-fg-subtle">{it.hint}</span>}
                  <CornerDownLeft className="hidden group-data-[selected=true]:block" />
                </Command.Item>
              ))}
            </Command.Group>
          ))}
        </Command.List>
        <div className="flex items-center gap-3 border-t border-border bg-bg-subtle px-3 py-1.5 text-2xs text-fg-subtle">
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> move
          </span>
          <span className="flex items-center gap-1">
            <Kbd>↵</Kbd> run
          </span>
          <span className="flex items-center gap-1">
            <Kbd>Esc</Kbd> close
          </span>
          <span className="flex-1" />
          <span>k9s syntax: :pods payments · :ctx · :ns</span>
        </div>
      </Command>
    </Dialog>
  )
}
