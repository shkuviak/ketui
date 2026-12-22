import { useState } from 'react'
import { scopeOf } from '@/store/scope'
import { Monitor, Moon, Plus, Settings, ShieldAlert, Sun, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { tabActions, useTabs, type Tab } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { Tip } from '@/components/ui/tooltip'
import { Kbd } from '@/components/ui/kbd'
import { ConnectionState } from '@/gen/ketui/v1/services_pb'
import { closeTabWithConfirm } from './tabCommands'
import { contextTone } from '@/features/contexts/accent'
import { useTabContexts } from './useTabContexts'

function scopeText(t: Tab) {
  if (!t.namespaces.length) return 'all ns'
  if (t.namespaces.length === 1) return t.namespaces[0]
  return `${t.namespaces[0]} +${t.namespaces.length - 1}`
}

function TabItem({ t, index, active }: { t: Tab; index: number; active: boolean }) {
  const info = useTabContexts(t)
  const [editing, setEditing] = useState(false)
  const prot = !!info?.protected
  const accent = info?.accent
  const red = prot && !accent
  const tone = contextTone(info)
  const state = info?.state
  const stateDot =
    state === ConnectionState.AUTH_ERROR ? 'bg-error' : state === ConnectionState.DEGRADED ? 'bg-warning' : state === ConnectionState.CONNECTING ? 'bg-progressing animate-pulse-soft' : null
  const label = info?.label ?? t.context
  return (
    <div
      role="tab"
      data-accent={accent}
      aria-selected={active}
      draggable
      onDragStart={(e) => e.dataTransfer.setData('text/ketui-tab', t.id)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        const id = e.dataTransfer.getData('text/ketui-tab')
        if (id) tabActions.move(id, index)
      }}
      onMouseDown={(e) => {
        if (e.button === 1) {
          e.preventDefault()
          closeTabWithConfirm(t.id)
        } else tabActions.activate(t.id)
      }}
      onDoubleClick={() => setEditing(true)}
      className={cn(
        'group relative flex h-[30px] max-w-64 min-w-0 shrink-0 cursor-default items-center gap-1.5 rounded-t-lg border border-b-0 pr-1 pl-2.5 text-xs transition-colors',
        active
          ? cn('border-border text-fg', red ? 'bg-[color-mix(in_oklab,var(--protected)_16%,var(--bg))]' : 'bg-[color-mix(in_oklab,var(--accent)_16%,var(--bg))]')
          : 'border-transparent text-fg-muted hover:bg-bg-muted/60 hover:text-fg',
      )}
    >
      {/* The bar's length tells the active Tab: its full width, or a short mark. */}
      {(active || accent) && (
        <span className={cn('absolute transition-all', active ? '-inset-x-px -top-px h-[3px] rounded-t-lg' : 'inset-x-[40%] top-0 h-[2px] rounded-b opacity-60', red ? 'bg-protected' : 'bg-accent')} />
      )}
      {prot && <ShieldAlert className="size-3.5 shrink-0 text-protected" aria-label="Protected Context" />}
      {stateDot && <span className={cn('size-1.5 shrink-0 rounded-full', stateDot)} />}
      {editing ? (
        <input
          autoFocus
          defaultValue={t.name ?? ''}
          placeholder={label}
          className="mono h-5 w-32 rounded border border-accent bg-bg px-1 text-xs outline-none"
          onBlur={(e) => {
            tabActions.rename(t.id, e.target.value)
            setEditing(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            if (e.key === 'Escape') setEditing(false)
          }}
        />
      ) : (
        <>
          <span {...tone} className={cn('mono truncate font-medium', tone.className, active && 'font-semibold')} title={scopeOf(t).title}>
            {t.name || label}
          </span>
          <span className="truncate text-fg-subtle">{t.name ? `${label} · ${scopeText(t)}` : scopeText(t)}</span>
        </>
      )}
      {index < 9 && <span className="hidden shrink-0 text-2xs text-fg-subtle/70 group-hover:inline">⌥{index + 1}</span>}
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close Tab"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => closeTabWithConfirm(t.id)}
        className={cn('rounded p-0.5 text-fg-subtle hover:bg-bg-muted hover:text-fg', active ? 'opacity-70' : 'opacity-0 group-hover:opacity-70')}
      >
        <X className="size-3" />
      </button>
    </div>
  )
}

export function TabBar() {
  const tabs = useTabs((s) => s.tabs)
  const activeId = useTabs((s) => s.activeId)
  const theme = useUi((s) => s.theme)
  return (
    <div className="flex h-[38px] shrink-0 items-end gap-0.5 border-b border-border bg-bg-subtle pr-2 pl-2" role="tablist">
      <div className="mr-2 mb-[7px] flex items-center gap-1.5 pl-1 select-none">
        <Logo />
        <span className="text-[12.5px] font-semibold tracking-[-0.02em]">ketui</span>
      </div>
      <div className="-mb-px flex min-w-0 flex-1 items-end gap-0.5 overflow-x-auto [scrollbar-width:none]">
        {tabs.map((t, i) => (
          <TabItem key={t.id} t={t} index={i} active={t.id === activeId} />
        ))}
        <Tip content={<span className="flex items-center gap-1">New Tab <Kbd className="border-bg/30 bg-transparent text-bg/80">Alt T</Kbd></span>}>
          <button type="button" className="mb-1 ml-1 rounded-md p-1 text-fg-subtle hover:bg-bg-muted hover:text-fg" onClick={() => ui.open({ type: 'context', mode: 'new-tab' })} aria-label="New Tab">
            <Plus className="size-3.5" />
          </button>
        </Tip>
      </div>
      <div className="mb-[5px] flex items-center gap-1">
        <button
          type="button"
          onClick={() => ui.open({ type: 'command' })}
          className="flex h-6 items-center gap-2 rounded-md border border-border bg-bg px-2 text-xs text-fg-subtle hover:border-border-strong hover:text-fg-muted"
        >
          Search or run a command
          <Kbd>⌘K</Kbd>
        </button>
        <Tip content={<span className="flex items-center gap-1">Settings <Kbd className="border-bg/30 bg-transparent text-bg/80">Ctrl ,</Kbd></span>}>
          <button type="button" className="rounded-md p-1.5 text-fg-subtle hover:bg-bg-muted hover:text-fg" onClick={() => ui.open({ type: 'settings' })} aria-label="Settings">
            <Settings className="size-3.5" />
          </button>
        </Tip>
        <Tip content={`Theme: ${theme}`}>
          <button type="button" className="rounded-md p-1.5 text-fg-subtle hover:bg-bg-muted hover:text-fg" onClick={() => ui.cycleTheme()} aria-label="Toggle theme">
            {theme === 'dark' ? <Moon className="size-3.5" /> : theme === 'light' ? <Sun className="size-3.5" /> : <Monitor className="size-3.5" />}
          </button>
        </Tip>
      </div>
    </div>
  )
}

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn('size-4', className)} aria-hidden>
      <rect width="32" height="32" rx="7" className="fill-fg" />
      <path d="M10 8v16M10 16l8-8M13 13l6 11" className="stroke-bg" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <circle cx="23.5" cy="10" r="2.5" className="fill-ok" />
    </svg>
  )
}
