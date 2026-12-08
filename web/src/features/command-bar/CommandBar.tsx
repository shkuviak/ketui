import { useEffect, useMemo, useState } from 'react'
import { Command } from 'cmdk'
import { create } from '@bufbuild/protobuf'
import { Box, Command as CommandIcon, CornerDownLeft, Globe, Layers, Server, ShieldAlert, TerminalSquare } from 'lucide-react'
import { toast } from 'sonner'
import { WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { Dialog } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { acquireFeed, feedKey, findSummaryInFeeds, liveFeeds, type WatchFeed } from '@/store/feed'
import { loadNamespaces, useCluster } from '@/store/cluster'
import { activeTab, tabActions, useActiveTab, type Tab } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { kindLabel, toKindId, toKindRef } from '@/lib/k8s'
import { cn } from '@/lib/utils'
import { HealthDot } from '@/components/HealthDot'
import { healthName } from '@/lib/k8s'
import { selectInTab, selFromSummary } from '@/features/actions/navigate'
import { ACTIONS, runAction, type ActionId } from '@/features/actions/actions'
import { openContextTab, closeTabWithConfirm } from '@/features/tabs/tabCommands'
import { parseCommand, rankItems, touchRecent, type PaletteItem, type Recents } from './rank'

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

/** Kinds indexed (in the Tab scope) while the bar is open so resources can be found by name. */
const INDEX_KINDS = [
  { group: 'apps', kind: 'Deployment' },
  { group: 'apps', kind: 'StatefulSet' },
  { group: 'apps', kind: 'DaemonSet' },
  { group: '', kind: 'Service' },
  { group: '', kind: 'Pod' },
  { group: '', kind: 'ConfigMap' },
  { group: '', kind: 'Secret' },
  { group: '', kind: 'Node' },
  { group: 'batch', kind: 'CronJob' },
  { group: 'batch', kind: 'Job' },
  { group: 'networking.k8s.io', kind: 'Ingress' },
  { group: '', kind: 'PersistentVolumeClaim' },
]

function useIndexFeeds(tab: Tab | undefined, open: boolean): number {
  const [tick, setTick] = useState(0)
  const kinds = useCluster((s) => (tab ? s.kinds[tab.context] : undefined))
  useEffect(() => {
    if (!open || !tab || !kinds) return
    const handles: Array<{ feed: WatchFeed; release: () => void }> = []
    for (const k of INDEX_KINDS) {
      const kind = kinds.find((x) => x.group === k.group && x.kind === k.kind)
      if (!kind || !kind.verbs.includes('watch')) continue
      const ns = kind.namespaced ? tab.namespaces : []
      const key = feedKey({ context: tab.context, namespaces: ns, selector: { kind: `${k.group}/${k.kind}` } })
      handles.push(acquireFeed(key, () => create(WatchRequestSchema, { context: tab.context, namespaces: ns, selector: { case: 'kind', value: { kind: toKindRef(toKindId(kind)) } } }), 60_000))
    }
    let pending = false
    const unsubs = handles.map((h) =>
      h.feed.subscribe(() => {
        if (pending) return
        pending = true
        setTimeout(() => {
          pending = false
          setTick((t) => t + 1)
        }, 150)
      }),
    )
    return () => {
      unsubs.forEach((u) => u())
      handles.forEach((h) => h.release())
    }
  }, [open, tab?.context, tab?.namespaces, kinds, tab])
  return tick
}

const EMPTY_KINDS: import('@/gen/ketui/v1/types_pb').Kind[] = []

function runOnSelection(id: ActionId) {
  const tab = activeTab()
  if (!tab) return
  const sel = tab.selection[tab.focus] ?? tab.selection.primary
  const s = findSummaryInFeeds(sel?.uid)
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
  const namespaces = useCluster((s) => (tab ? s.namespaces[tab.context] : undefined))
  const tick = useIndexFeeds(tab, open)

  useEffect(() => {
    if (open) {
      setQuery(overlay?.type === 'command' ? (overlay.initial ?? '') : '')
      if (tab) void loadNamespaces(tab.context)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const parsed = useMemo(() => parseCommand(query, kinds), [query, kinds])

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
      cmd('help', 'Keyboard shortcuts', () => ui.open({ type: 'help' }), ['help', 'keys', '?'], '?'),
      cmd('theme', 'Toggle theme (system → light → dark)', () => ui.cycleTheme(), ['theme', 'dark', 'light']),
      cmd('theme-dark', 'Theme: dark', () => ui.setTheme('dark'), ['theme dark'], undefined, parsed.type === 'theme' && parsed.theme === 'dark' ? 5000 : 0),
      cmd('theme-light', 'Theme: light', () => ui.setTheme('light'), ['theme light'], undefined, parsed.type === 'theme' && parsed.theme === 'light' ? 5000 : 0),
      cmd('theme-system', 'Theme: follow system', () => ui.setTheme('system'), ['theme system'], undefined, parsed.type === 'theme' && parsed.theme === 'system' ? 5000 : 0),
      cmd('back', 'Back', () => tabActions.back(tab.id), ['back', 'history'], 'Esc'),
    )
    for (const a of ACTIONS) {
      out.push(cmd(`action:${a.id}`, `${a.label} (selection)`, () => runOnSelection(a.id), [a.id, a.label.toLowerCase()], a.keys[0]))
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
    // Resources (only when searching, to keep the empty state calm)
    const q = query.trim().replace(/^:/, '')
    if (q.length >= 2 && parsed.type === 'none') {
      const seen = new Set<string>()
      for (const f of liveFeeds()) {
        for (const s of f.state.items.values()) {
          if (s.ref?.context !== ctx) continue
          const uid = s.ref.uid
          if (seen.has(uid)) continue
          seen.add(uid)
          if (s.ref.kind?.kind === 'Event') continue
          out.push({
            id: `res:${uid}`,
            group: 'Resources',
            title: s.ref.name,
            subtitle: `${s.ref.kind?.kind}${s.ref.namespace ? ` · ${s.ref.namespace}` : ''}`,
            keywords: [`${s.ref.namespace}/${s.ref.name}`],
            run: () => selectInTab(tab.id, selFromSummary(s)),
          })
        }
      }
    }
    return out
    // `tick` re-evaluates resources when index feeds update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, kinds, contexts, namespaces, parsed, query, tick])

  const ranked = useMemo(() => {
    const q = query.trim().replace(/^:/, '')
    const pool = parsed.type === 'context' ? items.filter((i) => i.group === 'Contexts') : items
    return rankItems(pool, parsed.type === 'context' ? '' : q, recents).filter((r) => r.score > -1e5)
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
    if (!open) return m
    for (const r of ranked) {
      if (r.item.group === 'Resources') {
        const s = findSummaryInFeeds(r.item.id.slice(4))
        if (s) m.set(r.item.id, s)
      }
    }
    return m
  }, [ranked, open])

  // Group in display order, keeping rank order within groups; with an empty query show recents first.
  const groups = useMemo(() => {
    const order = query.trim() ? ['Best match', 'Kinds', 'Resources', 'Commands', 'Contexts', 'Namespaces'] : ['Recent', 'Kinds', 'Commands', 'Contexts', 'Namespaces']
    const g = new Map<string, PaletteItem[]>()
    ranked.forEach((r, i) => {
      let name: string = r.item.group
      if (!query.trim() && recents[r.item.id]) name = 'Recent'
      if (query.trim() && i === 0) name = 'Best match'
      if (!g.has(name)) g.set(name, [])
      g.get(name)!.push(r.item)
    })
    return order.filter((n) => g.has(n)).map((n) => ({ name: n, items: g.get(n)!.slice(0, n === 'Kinds' && !query.trim() ? 12 : 30) }))
  }, [ranked, query, recents])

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
            data-autofocus
            value={query}
            onValueChange={setQuery}
            placeholder="Kinds, resources, commands, contexts…  (try “deploy payments”, “ctx prod”)"
            className="h-11 flex-1 bg-transparent text-[13.5px] text-fg outline-none placeholder:text-fg-subtle"
          />
          {tab && <span className="mono shrink-0 rounded bg-bg-muted px-1.5 py-0.5 text-2xs text-fg-muted">{tab.context}</span>}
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
