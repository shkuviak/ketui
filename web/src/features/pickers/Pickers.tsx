import { useEffect, useMemo, useState } from 'react'
import { Command } from 'cmdk'
import { ArrowDown, ArrowUp, Check, ShieldAlert } from 'lucide-react'
import { ConnectionState } from '@/gen/ketui/v1/services_pb'
import { Dialog, DialogFooter } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { loadNamespaces, useCluster } from '@/store/cluster'
import { tabActions, useActiveTab, useTabs } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { defaultNamespacesFor, newTab } from '@/features/tabs/tabCommands'

const listCls =
  'max-h-[min(420px,60vh)] overflow-y-auto p-1.5 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-fg-subtle [&_[cmdk-group-heading]]:uppercase'
const itemCls = 'flex h-8 cursor-default items-center gap-2.5 rounded-md px-2 text-sm data-[selected=true]:bg-bg-muted'
const inputCls = 'h-11 w-full border-b border-border bg-transparent px-3.5 text-[13.5px] outline-none placeholder:text-fg-subtle'

/** `n`: pick one namespace, several (Space toggles) or all (US-4.1). */
export function NamespacePicker() {
  const open = useUi((s) => s.overlay?.type === 'namespaces')
  const tab = useActiveTab()
  const all = useCluster((s) => (tab ? s.namespaces[tab.context] : undefined))
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState('')

  useEffect(() => {
    if (open && tab) {
      void loadNamespaces(tab.context, true)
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
  return (
    <Dialog open={open} onOpenChange={(o) => !o && ui.close()} scope="overlay:namespaces" top label="Namespace Scope" className="w-[min(460px,calc(100vw-32px))]">
      <Command
        loop
        value={cursor}
        onValueChange={setCursor}
        onKeyDown={(e) => {
          if (e.key === ' ' && cursor && cursor !== '__all') {
            e.preventDefault()
            toggle(cursor)
          } else if (e.key === 'Enter' && picked.size > 0 && !(picked.size === 1 && picked.has(cursor)) && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            apply([...picked])
          }
        }}
        label="Namespaces"
      >
        <Command.Input data-autofocus value={query} onValueChange={setQuery} placeholder={`Namespaces of ${tab?.context ?? ''}…`} className={inputCls} />
        <Command.List className={listCls}>
          <Command.Empty className="py-6 text-center text-sm text-fg-muted">No namespace matches</Command.Empty>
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

/** Alt+T (new Tab) or "switch Context" fuzzy picker, current Context preselected (US-3.1). */
export function ContextPicker() {
  const overlay = useUi((s) => s.overlay)
  const open = overlay?.type === 'context'
  const mode = overlay?.type === 'context' ? overlay.mode : 'new-tab'
  const contexts = useCluster((s) => s.contexts)
  const tab = useActiveTab()
  const tabs = useTabs((s) => s.tabs)
  const current = tab?.context ?? contexts.find((c) => c.current)?.name ?? ''
  const [cursor, setCursor] = useState(current)
  useEffect(() => {
    if (open) setCursor(contexts.some((c) => c.name === current) ? current : (contexts[0]?.name ?? ''))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const pick = (name: string) => {
    ui.close()
    if (mode === 'switch' && tab) tabActions.setContext(tab.id, name, defaultNamespacesFor(name))
    else newTab(name)
  }
  const sorted = useMemo(() => [...contexts].sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name)), [contexts])
  return (
    <Dialog open={open} onOpenChange={(o) => !o && ui.close()} scope="overlay:context" top label="Choose Context" className="w-[min(500px,calc(100vw-32px))]">
      <Command loop value={cursor} onValueChange={setCursor} label="Contexts">
        <Command.Input data-autofocus placeholder={mode === 'new-tab' ? 'New Tab on Context…' : 'Switch this Tab to Context…'} className={inputCls} />
        <Command.List className={listCls}>
          <Command.Empty className="py-6 text-center text-sm text-fg-muted">No Context matches</Command.Empty>
          {sorted.map((c) => {
            const open = tabs.filter((t) => t.context === c.name).length
            return (
              <Command.Item key={c.name} value={c.name} onSelect={() => pick(c.name)} className={itemCls}>
                <span className={cn('size-1.5 shrink-0 rounded-full', c.state === ConnectionState.READY ? 'bg-ok' : c.state === ConnectionState.AUTH_ERROR ? 'bg-error' : c.state === ConnectionState.DEGRADED ? 'bg-warning' : 'bg-unknown/60')} />
                <span className={cn('mono', c.protected && 'text-protected')}>{c.name}</span>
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
      </Command>
    </Dialog>
  )
}

/** Shift+O sort picker. */
export function SortPicker() {
  const overlay = useUi((s) => s.overlay)
  const open = overlay?.type === 'sort'
  const tabsState = useTabs()
  if (!open || overlay?.type !== 'sort') return null
  const [tabId, ...rest] = overlay.paneKey.split('|')
  const sortKey = rest.join('|')
  const tab = tabsState.tabs.find((t) => t.id === tabId)
  const cur = tab?.sort[sortKey]
  const apply = (id: string) => {
    tabActions.setSort(tabId, sortKey, { id, desc: cur?.id === id ? !cur.desc : false })
    ui.close()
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
