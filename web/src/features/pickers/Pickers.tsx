import { useEffect, useMemo, useState } from 'react'
import { useTabScope, useScopeNamespaces, reloadScopeNamespaces } from '@/store/useScope'
import { scopeOf } from '@/store/scope'
import { Command } from 'cmdk'
import { ArrowDown, ArrowUp, Check, ExternalLink, ShieldAlert } from 'lucide-react'
import { openUrl } from '@/lib/openUrl'
import { ConnectionState } from '@/gen/ketui/v1/services_pb'
import { Dialog, DialogFooter } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useCluster } from '@/store/cluster'
import { contextTone } from '@/features/contexts/accent'
import { tabActions, useActiveTab, useTabs } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { newTab, setTabContexts } from '@/features/tabs/tabCommands'


const listCls =
  'max-h-[min(420px,60vh)] overflow-y-auto p-1.5 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-fg-subtle [&_[cmdk-group-heading]]:uppercase'
const itemCls = 'flex h-8 cursor-default items-center gap-2.5 rounded-md px-2 text-sm data-[selected=true]:bg-bg-muted'
const inputCls = 'h-11 w-full border-b border-border bg-transparent px-3.5 text-[13.5px] outline-none placeholder:text-fg-subtle'

/**
 * `n`: pick one namespace, several (Space toggles) or all (US-4.1). A fleet Tab lists the
 * namespaces of all its members: a scope applies in each Context where the namespace exists.
 */
export function NamespacePicker() {
  const open = useUi((s) => s.overlay?.type === 'namespaces')
  const tab = useActiveTab()
  const scope = useTabScope(tab)
  const all = useScopeNamespaces(tab)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState('')

  useEffect(() => {
    if (open && tab) {
      reloadScopeNamespaces(scope)
      setPicked(new Set(tab.namespaces))
      setQuery('')
      setCursor(tab.namespaces[0] ?? '__all')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const apply = (ns: string[]) => {
    if (tab) tabActions.setNamespaces(tab.id, ns)
    ui.close()
  }
  const toggle = (ns: string) =>
    setPicked((p) => {
      const n = new Set(p)
      if (n.has(ns)) n.delete(ns)
      else n.add(ns)
      return n
    })

  const list = all ?? []
  // A namespace that isn't listed (still loading, or no permission to list them) can be typed.
  const typed = query.trim()
  const other = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(typed) && !list.includes(typed) ? typed : ''
  return (
    <Dialog open={open} onOpenChange={(o) => !o && ui.close()} scope="overlay:namespaces" top label="Namespace Scope" className="w-[min(460px,calc(100vw-32px))]">
      <Command
        loop
        value={cursor}
        onValueChange={setCursor}
        onKeyDown={(e) => {
          if (e.key === ' ' && cursor && !cursor.startsWith('__')) {
            e.preventDefault()
            toggle(cursor)
          } else if (e.key === 'Enter' && picked.size > 0 && !(picked.size === 1 && picked.has(cursor)) && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            apply([...picked])
          }
        }}
        label="Namespaces"
      >
        <Command.Input data-autofocus value={query} onValueChange={setQuery} placeholder={`Namespaces of ${scope.contexts.join(', ')}…`} className={inputCls} />
        <Command.List className={listCls}>
          <Command.Empty className="py-6 text-center text-sm text-fg-muted">{all ? 'No namespace matches' : 'Loading namespaces…'}</Command.Empty>
          <Command.Item value="__all" keywords={['all', '*']} onSelect={() => apply([])} className={itemCls}>
            <span className="flex w-4 justify-center">{tab?.namespaces.length === 0 && <Check className="size-3.5 text-accent" />}</span>
            <span className="font-medium">All namespaces</span>
          </Command.Item>
          {picked.size > 1 && (
            <Command.Item value="__apply" keywords={['apply', 'selected']} onSelect={() => apply([...picked])} className={itemCls}>
              <span className="w-4" />
              <span className="font-medium text-accent">Apply {picked.size} selected</span>
              <span className="text-xs text-fg-subtle">{[...picked].join(', ')}</span>
            </Command.Item>
          )}
          <Command.Group heading="Namespaces">
            {list.map((ns) => (
              <Command.Item
                key={ns}
                value={ns}
                onSelect={() => {
                  // Enter: with a multi-selection in progress apply it, otherwise pick just this one.
                  if (picked.size > 1 && picked.has(ns)) apply([...picked])
                  else apply([ns])
                }}
                className={itemCls}
              >
                <span
                  role="checkbox"
                  aria-checked={picked.has(ns)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    toggle(ns)
                  }}
                  className={cn('flex size-3.5 items-center justify-center rounded-[4px] border', picked.has(ns) ? 'border-accent bg-accent text-accent-fg' : 'border-border-strong')}
                >
                  {picked.has(ns) && <Check className="size-2.5" strokeWidth={3} />}
                </span>
                <span className="mono">{ns}</span>
              </Command.Item>
            ))}
          </Command.Group>
          {other && (
            <Command.Item value={`__other ${other}`} keywords={[other]} onSelect={() => apply([other])} className={itemCls}>
              <span className="w-4" />
              <span>
                Go to <span className="mono">{other}</span>
              </span>
              <span className="text-xs text-fg-subtle">{all ? 'not in the list' : 'the list is loading'}</span>
            </Command.Item>
          )}
        </Command.List>
        <DialogFooter
          hint={
            <span className="flex items-center gap-2">
              <span className="flex items-center gap-1">
                <Kbd>Space</Kbd> toggle
              </span>
              <span className="flex items-center gap-1">
                <Kbd>↵</Kbd> pick / apply
              </span>
            </span>
          }
        >
          <span className="text-xs text-fg-subtle">{picked.size ? `${picked.size} selected` : 'all'}</span>
        </DialogFooter>
      </Command>
    </Dialog>
  )
}

/**
 * Alt+T (new Tab) or "switch Context" fuzzy picker, current Context preselected (US-3.1). Space
 * marks several Contexts; applying two or more makes a fleet Tab (US-3.5).
 */
export function ContextPicker() {
  const overlay = useUi((s) => s.overlay)
  const open = overlay?.type === 'context'
  const mode = overlay?.type === 'context' ? overlay.mode : 'new-tab'
  const contexts = useCluster((s) => s.contexts)
  const tab = useActiveTab()
  const tabs = useTabs((s) => s.tabs)
  const current = tab?.context ?? contexts.find((c) => c.current)?.name ?? ''
  const [cursor, setCursor] = useState(current)
  // Marked Contexts, in marking order (the first one becomes the fleet Tab's Context).
  const [marked, setMarked] = useState<string[]>([])
  useEffect(() => {
    if (open) {
      setCursor(contexts.some((c) => c.name === current) ? current : (contexts[0]?.name ?? ''))
      setMarked(mode === 'switch' && tab && scopeOf(tab).fleet ? [...scopeOf(tab).contexts] : [])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const apply = (names: string[]) => {
    ui.close()
    if (mode === 'switch' && tab) setTabContexts(tab.id, names)
    else newTab(names)
  }
  const toggle = (name: string) => setMarked((m) => (m.includes(name) ? m.filter((x) => x !== name) : [...m, name]))
  const sorted = useMemo(() => [...contexts].sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name)), [contexts])
  const fleet = marked.length > 1
  return (
    <Dialog open={open} onOpenChange={(o) => !o && ui.close()} scope="overlay:context" top label="Choose Context" className="w-[min(500px,calc(100vw-32px))]">
      <Command
        loop
        value={cursor}
        onValueChange={setCursor}
        label="Contexts"
        onKeyDown={(e) => {
          if (e.key === ' ' && cursor && cursor !== '__fleet') {
            e.preventDefault()
            toggle(cursor)
          }
        }}
      >
        <Command.Input data-autofocus placeholder={mode === 'new-tab' ? 'New Tab on Context… (Space marks several)' : 'Switch this Tab to Context… (Space marks several)'} className={inputCls} />
        <Command.List className={listCls}>
          <Command.Empty className="py-6 text-center text-sm text-fg-muted">No Context matches</Command.Empty>
          {fleet && (
            <Command.Item forceMount value="__fleet" keywords={['fleet', 'apply', 'selected']} onSelect={() => apply(marked)} className={itemCls}>
              <span className="w-4" />
              <span className="font-medium text-accent">{mode === 'switch' ? 'Show' : 'Open'} {marked.length} Contexts together</span>
              <span className="truncate text-xs text-fg-subtle">{marked.join(', ')}</span>
            </Command.Item>
          )}
          {sorted.map((c) => {
            const open = tabs.filter((t) => scopeOf(t).contexts.includes(c.name)).length
            const on = marked.includes(c.name)
            const tone = contextTone(c)
            return (
              <Command.Item
                key={c.name}
                value={c.name}
                // Enter: with several marked (this one among them) apply them, otherwise just this one.
                onSelect={() => apply(fleet && on ? marked : [c.name])}
                className={itemCls}
              >
                <span
                  role="checkbox"
                  aria-checked={on}
                  aria-label={`Mark ${c.name}`}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    toggle(c.name)
                  }}
                  className={cn('flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border', on ? 'border-accent bg-accent text-accent-fg' : 'border-border-strong')}
                >
                  {on && <Check className="size-2.5" strokeWidth={3} />}
                </span>
                <span className={cn('size-1.5 shrink-0 rounded-full', c.state === ConnectionState.READY ? 'bg-ok' : c.state === ConnectionState.AUTH_ERROR ? 'bg-error' : c.state === ConnectionState.DEGRADED ? 'bg-warning' : 'bg-unknown/60')} />
                <span {...tone} className={cn('mono', tone.className)}>
                  {c.name}
                </span>
                {c.protected && <ShieldAlert className="size-3.5 text-protected" />}
                {c.readOnly && <span className="rounded bg-protected-soft px-1 text-2xs text-protected">read-only</span>}
                {c.current && <span className="rounded bg-bg-muted px-1 text-2xs text-fg-muted">current</span>}
                <span className="flex-1" />
                <span className="truncate text-xs text-fg-subtle">{c.cluster}</span>
                {open > 0 && <span className="text-2xs text-fg-subtle">{open} tab{open > 1 ? 's' : ''}</span>}
              </Command.Item>
            )
          })}
        </Command.List>
        <DialogFooter
          hint={
            <span className="flex items-center gap-2">
              <span className="flex items-center gap-1">
                <Kbd>Space</Kbd> mark several
              </span>
              <span className="flex items-center gap-1">
                <Kbd>↵</Kbd> open
              </span>
            </span>
          }
        >
          <span className="text-xs text-fg-subtle">{marked.length ? `${marked.length} marked` : ''}</span>
        </DialogFooter>
      </Command>
    </Dialog>
  )
}

/** `o` on an Ingress with several URLs: pick one; `↵` opens it in the browser. */
export function UrlPicker() {
  const overlay = useUi((s) => s.overlay)
  if (overlay?.type !== 'urls') return null
  return (
    <Dialog open onOpenChange={(o) => !o && ui.close()} scope="overlay:urls" top label={overlay.title} className="w-[min(560px,calc(100vw-32px))]">
      <Command loop label="URLs">
        <Command.Input data-autofocus placeholder={overlay.title} className={inputCls} />
        <Command.List className={listCls}>
          <Command.Empty className="py-6 text-center text-sm text-fg-muted">No URL matches</Command.Empty>
          {overlay.urls.map((u) => (
            <Command.Item
              key={u}
              value={u}
              onSelect={() => {
                ui.close()
                openUrl(u)
              }}
              className={itemCls}
            >
              <ExternalLink className="size-3.5 shrink-0 text-fg-subtle" />
              <span className="mono truncate">{u}</span>
            </Command.Item>
          ))}
        </Command.List>
      </Command>
    </Dialog>
  )
}

/** Shift+O sort picker. */
export function SortPicker() {
  const overlay = useUi((s) => s.overlay)
  if (overlay?.type !== 'sort') return null
  const cur = overlay.current
  const apply = (id: string) => {
    ui.close()
    overlay.onPick({ id, desc: cur?.id === id ? !cur.desc : false })
  }
  return (
    <Dialog open onOpenChange={(o) => !o && ui.close()} scope="overlay:sort" top label="Sort by" className="w-[min(360px,calc(100vw-32px))]">
      <Command loop label="Sort by" defaultValue={cur?.id}>
        <Command.Input data-autofocus placeholder="Sort by column…" className={inputCls} />
        <Command.List className={listCls}>
          {overlay.columns.map((c) => (
            <Command.Item key={c.id} value={c.id} keywords={[c.title]} onSelect={() => apply(c.id)} className={itemCls}>
              <span className="flex w-4 justify-center text-accent">{cur?.id === c.id && (cur.desc ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />)}</span>
              <span className="capitalize">{c.title.toLowerCase()}</span>
              {cur?.id === c.id && <span className="ml-auto text-2xs text-fg-subtle">↵ reverses</span>}
            </Command.Item>
          ))}
        </Command.List>
      </Command>
    </Dialog>
  )
}
