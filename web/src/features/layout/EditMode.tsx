import { toast } from 'sonner'
import { scopeOf } from '@/store/scope'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Command } from 'cmdk'
import { ArrowDown, ArrowUp, Check, CircleAlert, Columns3, GripVertical, Link2, Search } from 'lucide-react'
import type { LayoutNode, LayoutPane } from '@/gen/ketui/v1/services_pb'
import type { Kind, RelationInfo } from '@/gen/ketui/v1/types_pb'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { kindKey, kindLabel, POD, sameKind, type KindId } from '@/lib/k8s'
import { loadRelations, useCluster } from '@/store/cluster'
import { tabActions, useTabs, type LayoutEdit, type Tab } from '@/store/tabs'
import { ui } from '@/store/ui'
import { availableColumns } from '@/features/table/columns'
import { cancelEdit, commitEdit, type EffectiveLayout } from './state'
import {
  effectiveSource,
  findPane,
  isTableView,
  leaves,
  MAX_PANES,
  mkPane,
  move,
  moveToNeighbour,
  newPaneId,
  remove,
  resizePane,
  setColumns,
  setFilter,
  setSort,
  setSource,
  setView,
  split,
  updatePane,
  validate,
  type Arrow,
  type Dir,
  type Edge,
  type LayoutIssue,
  type ViewName,
} from './tree'
import { paneTitle, relationColumns, relationTitle, VIEW_HELP, VIEW_LABEL } from './views'
import { primaryViewOf } from '@/features/panes/primaryViews'

// ---------- helpers ----------

function editOf(tabId: string): LayoutEdit | null {
  return useTabs.getState().tabs.find((t) => t.id === tabId)?.edit ?? null
}

function upd(tabId: string, fn: (e: LayoutEdit) => Partial<LayoutEdit> | null) {
  tabActions.updateEdit(tabId, fn)
}

/** Kind whose rows a Pane shows, derived statically from the tree (column picker, view picker). */
function staticKind(root: LayoutNode, id: string, layoutKind: KindId | undefined, relations: Record<string, RelationInfo[]>, seen = new Set<string>()): KindId | undefined {
  const p = findPane(root, id)
  if (!p || seen.has(id)) return undefined
  seen.add(id)
  if (p.view === 'primary') return layoutKind
  if (p.view === 'containers') return POD
  if (p.view !== 'relation') return undefined
  const src = effectiveSource(root, id)
  const from = src ? staticKind(root, src, layoutKind, relations, seen) : layoutKind
  const t = from ? relations[kindKey(from)]?.find((r) => r.name === p.relation)?.target : undefined
  if (t?.kind) return { group: t.group, version: t.version, kind: t.kind }
  if (p.relation === 'events') return { group: '', version: 'v1', kind: 'Event' }
  if (p.relation === 'pods') return POD
  return undefined
}

/** Kind a Pane's input has (the rows of its source), for the Relations it can show. */
function inputKind(root: LayoutNode, id: string, layoutKind: KindId | undefined, relations: Record<string, RelationInfo[]>): KindId | undefined {
  const src = effectiveSource(root, id)
  return src ? staticKind(root, src, layoutKind, relations) : layoutKind
}

const ALL_RELATIONS = ['pods', 'events', 'owned', 'owner', 'node', 'services', 'configmaps', 'secrets', 'pvcs', 'pv']

// ---------- keys ----------

/** Edit-mode keys (user-specs §16.3), in a modal scope above the Panes. */
export function EditKeys({ tab, active, eff }: { tab: Tab; active: boolean; eff: EffectiveLayout | undefined }) {
  const edit = tab.edit
  const scope = `layout-edit:${tab.id}`
  useScope(scope, LEVEL.panel + 5, active && !!edit, true)
  const id = tab.id
  const focusId = edit?.focus ?? ''

  const doSplit = (dir: Dir) => {
    const e = editOf(id)
    if (!e) return
    const fresh = newPaneId(e.root, 'pane')
    upd(id, (x) => ({ root: split(x.root, x.focus, dir, mkPane({ id: fresh, view: '' })), focus: fresh, picker: { type: 'view', fresh: true } }))
  }
  const doRemove = () => {
    const e = editOf(id)
    const p = e && findPane(e.root, e.focus)
    if (!e || !p) return
    if (p.view === 'primary') {
      toastPrimary()
      return
    }
    const list = leaves(e.root)
    const i = list.findIndex((x) => x.id === p.id)
    const next = list[i + 1] ?? list[i - 1]
    upd(id, (x) => ({ root: remove(x.root, x.focus), focus: next?.id ?? '' }))
  }
  const cycle = (d: number) =>
    upd(id, (e) => {
      const list = leaves(e.root)
      const i = list.findIndex((x) => x.id === e.focus)
      return { focus: list[(i + d + list.length) % list.length]?.id ?? e.focus }
    })
  const openPicker = (type: 'view' | 'source' | 'columns') => {
    const e = editOf(id)
    const p = e && findPane(e.root, e.focus)
    if (!p) return
    if (type === 'view' && p.view === 'primary') {
      toastPrimary('The Primary Pane always lists the Layout’s kind. Use c for its columns.')
      return
    }
    if (type === 'source' && p.view === 'primary') {
      toastPrimary('The Primary Pane drives the others; it follows nothing.')
      return
    }
    if (type === 'columns' && !(p.view === 'primary' || p.view === 'relation')) {
      toastPrimary('Columns apply to table Panes (primary, relation).')
      return
    }
    upd(id, () => ({ picker: { type } }))
  }
  const arrows: Arrow[] = ['left', 'right', 'up', 'down']
  useKeys(scope, [
    { keys: ['|'], description: 'Split to the right', group: 'Edit layout', handler: () => doSplit('row') },
    { keys: ['-'], description: 'Split below', group: 'Edit layout', handler: () => doSplit('column') },
    { keys: ['x'], description: 'Remove the Pane', group: 'Edit layout', handler: doRemove },
    { keys: ['v'], description: 'Choose the Pane View', group: 'Edit layout', handler: () => openPicker('view') },
    { keys: ['f'], description: 'Choose the source', group: 'Edit layout', handler: () => openPicker('source') },
    { keys: ['c'], description: 'Columns, sort and filter', group: 'Edit layout', handler: () => openPicker('columns') },
    ...arrows.map((a) => ({
      keys: [`alt+arrow${a}`],
      description: a === 'left' ? 'Resize (Alt + arrows)' : `Resize ${a}`,
      group: 'Edit layout',
      hidden: a !== 'left',
      handler: () => upd(id, (e) => ({ root: resizePane(e.root, e.focus, a) })),
    })),
    ...arrows.map((a) => ({
      keys: [`shift+arrow${a}`],
      description: a === 'left' ? 'Move to the neighbouring slot (Shift + arrows)' : `Move ${a}`,
      group: 'Edit layout',
      hidden: a !== 'left',
      handler: () => upd(id, (e) => ({ root: moveToNeighbour(e.root, e.focus, a) })),
    })),
    { keys: ['tab'], description: 'Focus the next Pane', group: 'Edit layout', handler: () => cycle(1) },
    { keys: ['shift+tab'], description: 'Focus the previous Pane', group: 'Edit layout', handler: () => cycle(-1) },
    { keys: ['enter'], description: 'Keep the changes (this Tab)', group: 'Edit layout', handler: () => void commitEdit(id) },
    { keys: ['escape'], description: 'Discard the changes', group: 'Edit layout', handler: () => cancelEdit(id) },
    { keys: ['ctrl+k', 'meta+k'], description: 'Command Bar', group: 'Global', inInput: true, handler: () => ui.open({ type: 'command' }) },
    { keys: [':'], description: 'Command Bar (Layout menu: :layout)', group: 'Global', handler: () => ui.open({ type: 'command', initial: 'layout ' }) },
    { keys: ['?'], description: 'Keyboard shortcuts', group: 'Global', handler: () => ui.open({ type: 'help' }) },
  ])
  return edit?.picker && focusId ? <PickerHost tab={tab} edit={edit} eff={eff} /> : null
}

function toastPrimary(msg = 'The Primary Pane can’t be removed.') {
  toast.message(msg)
}

// ---------- overlay on each Pane ----------

const EDGES: Edge[] = ['left', 'right', 'top', 'bottom']

function edgeAt(e: React.PointerEvent, el: HTMLElement): Edge {
  const r = el.getBoundingClientRect()
  const x = (e.clientX - r.left) / r.width
  const y = (e.clientY - r.top) / r.height
  const d: Record<Edge, number> = { left: x, right: 1 - x, top: y, bottom: 1 - y }
  return EDGES.reduce((a, b) => (d[b] < d[a] ? b : a))
}

const PREVIEW: Record<Edge, string> = {
  left: 'inset-y-1 left-1 w-[calc(50%-4px)]',
  right: 'inset-y-1 right-1 w-[calc(50%-4px)]',
  top: 'inset-x-1 top-1 h-[calc(50%-4px)]',
  bottom: 'inset-x-1 bottom-1 h-[calc(50%-4px)]',
}

/** Outline, view / source label, errors and drop zones of one Pane in edit mode. */
export function EditOverlay({ tab, pane, focused }: { tab: Tab; pane: LayoutPane; focused: boolean }) {
  const tabId = tab.id
  const relations = useCluster((s) => s.relations)
  const ref = useRef<HTMLDivElement>(null)
  if (!tab.edit) return null
  const edit = tab.edit
  const root = edit.root
  const issues = validate(root).filter((i) => i.paneId === pane.id)
  const src = effectiveSource(root, pane.id)
  const srcPane = src ? findPane(root, src) : undefined
  const dragging = edit.drag
  const isDragged = dragging?.id === pane.id
  const over = dragging?.over?.target === pane.id ? dragging.over.edge : undefined
  const primaryTitle = primaryViewOf(tab.primary.kind)?.label ?? kindLabel(tab.primary.kind)
  const title = pane.view ? paneTitle(pane, relations[kindKey(POD)], primaryTitle) : 'New Pane'
  const srcTitle = srcPane ? `${srcPane.view === 'primary' ? 'primary' : srcPane.id}` : ''

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    upd(tabId, () => ({ focus: pane.id }))
    const x0 = e.clientX
    const y0 = e.clientY
    let started = false
    const moveH = (ev: PointerEvent) => {
      if (!started && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 4) {
        started = true
        document.body.style.cursor = 'grabbing'
        upd(tabId, () => ({ drag: { id: pane.id } }))
      }
    }
    const up = () => {
      window.removeEventListener('pointermove', moveH)
      window.removeEventListener('pointerup', up)
      document.body.style.cursor = ''
      if (!started) return
      upd(tabId, (x) => {
        const o = x.drag?.over
        return { drag: null, ...(o && x.drag ? { root: move(x.root, x.drag.id, o.target, o.edge) } : {}) }
      })
    }
    window.addEventListener('pointermove', moveH)
    window.addEventListener('pointerup', up)
  }

  return (
    <div
      ref={ref}
      className={cn(
        'absolute inset-0 z-30 flex flex-col overflow-hidden',
        focused ? 'outline-2 -outline-offset-2 outline-accent' : 'outline-1 -outline-offset-1 outline-dashed outline-border-strong',
      )}
      onMouseDown={() => upd(tabId, (x) => (x.focus === pane.id ? null : { focus: pane.id }))}
      onPointerMove={(e) => {
        if (!dragging || isDragged || !ref.current) return
        const edge = edgeAt(e, ref.current)
        if (dragging.over?.target !== pane.id || dragging.over.edge !== edge) upd(tabId, (x) => (x.drag ? { drag: { ...x.drag, over: { target: pane.id, edge } } } : null))
      }}
      onPointerLeave={() => {
        if (dragging?.over?.target === pane.id) upd(tabId, (x) => (x.drag ? { drag: { id: x.drag.id } } : null))
      }}
      data-edit-pane={pane.id}
    >
      <div
        className={cn(
          'flex h-8 shrink-0 cursor-grab items-center gap-2 border-b px-2 text-xs select-none active:cursor-grabbing',
          focused ? 'border-accent/40 bg-[color-mix(in_oklab,var(--accent)_22%,var(--bg))] text-fg' : 'border-border bg-bg-muted text-fg',
        )}
        onPointerDown={startDrag}
        title="Drag onto another Pane's edge to move it"
      >
        <GripVertical className={cn('size-3.5 shrink-0', focused ? 'text-accent' : 'opacity-60')} />
        <span className="truncate font-semibold">{title}</span>
        <span className={cn('mono truncate text-2xs', focused ? 'text-accent' : 'text-fg-subtle')}>#{pane.id}</span>
        <span className="flex-1" />
        {pane.view && pane.view !== 'primary' && (
          <span className={cn('flex shrink-0 items-center gap-1 rounded px-1.5 py-px text-2xs', focused ? 'bg-bg-elevated text-fg' : 'bg-bg-elevated text-fg-muted')}>
            <Link2 className="size-3" />
            {srcTitle || '—'}
            {!pane.source && <span className="opacity-70">(default)</span>}
          </span>
        )}
      </div>
      <div className={cn('relative flex min-h-0 flex-1 flex-col items-center justify-center gap-1 p-3 text-center', 'bg-bg/70 backdrop-blur-[1.5px]')}>
        <div className={cn('text-sm font-semibold', focused ? 'text-accent' : 'text-fg', over && 'invisible')}>{pane.view === 'primary' ? `Primary · ${primaryTitle}` : pane.view ? `${VIEW_LABEL[pane.view as ViewName] ?? pane.view}${pane.view === 'relation' ? ` · ${relationTitle(pane.relation, relations[kindKey(POD)])}` : ''}` : 'Choose a view'}</div>
        {pane.view && <div className={cn('max-w-[28ch] text-2xs text-fg-subtle', over && 'invisible')}>{VIEW_HELP[pane.view as ViewName]}</div>}
        {focused && !dragging && !edit.picker && (
          <div className="mt-1.5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-2xs text-fg-muted">
            <KeyHint k="v">view</KeyHint>
            {pane.view !== 'primary' && <KeyHint k="f">source</KeyHint>}
            {(pane.view === 'primary' || pane.view === 'relation') && <KeyHint k="c">columns</KeyHint>}
            <KeyHint k="|">split</KeyHint>
            <KeyHint k="-">below</KeyHint>
            {pane.view !== 'primary' && <KeyHint k="x">remove</KeyHint>}
          </div>
        )}
        {(pane.columns.length > 0 || pane.sort?.column || pane.filter) && !dragging && (
          <div className="mt-1 flex max-w-full flex-wrap justify-center gap-1 text-2xs text-fg-subtle">
            {pane.columns.length > 0 && <span className="rounded bg-bg-muted px-1.5">{pane.columns.length} columns</span>}
            {pane.sort?.column && (
              <span className="rounded bg-bg-muted px-1.5">
                sort {pane.sort.column} {pane.sort.desc ? '↓' : '↑'}
              </span>
            )}
            {pane.filter && <span className="mono rounded bg-bg-muted px-1.5">/{pane.filter}</span>}
          </div>
        )}
        {issues.length > 0 && (
          <div className="absolute inset-x-2 bottom-2 flex flex-col gap-1">
            {issues.map((i, n) => (
              <div key={n} className="flex items-start gap-1.5 rounded-md border border-error/30 bg-error/10 px-2 py-1 text-left text-2xs text-error">
                <CircleAlert className="mt-px size-3 shrink-0" />
                <span>{i.message}</span>
              </div>
            ))}
          </div>
        )}
        {isDragged && (
          <div className="absolute inset-0 flex items-center justify-center bg-bg-muted/90 text-xs font-medium text-fg-muted [background-image:repeating-linear-gradient(135deg,transparent_0_8px,var(--border)_8px_9px)]">
            <span className="rounded-md bg-bg-elevated px-2 py-1 shadow-pop">Drop on another Pane’s edge</span>
          </div>
        )}
        {dragging && !isDragged && (
          <>
            {over && (
              <span className={cn('pointer-events-none absolute flex items-center justify-center rounded-md border-2 border-accent bg-accent/15 text-2xs font-medium text-accent', PREVIEW[over])}>
                {over === 'left' || over === 'right' ? `Move ${over}` : over === 'top' ? 'Move above' : 'Move below'}
              </span>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function KeyHint({ k, children }: { k: string; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1">
      <Kbd>{k}</Kbd>
      {children}
    </span>
  )
}

// ---------- bottom bar ----------

export function EditBar({ tab, eff, issues }: { tab: Tab; eff: EffectiveLayout | undefined; issues: LayoutIssue[] }) {
  const edit = tab.edit
  if (!edit) return null
  const n = leaves(edit.root).length
  return (
    <div className="flex h-9 shrink-0 items-center gap-3 border-t border-accent/30 bg-accent-soft px-3 text-xs">
      <span className="flex items-center gap-1.5 font-semibold text-accent">
        <Columns3 className="size-3.5" />
        Editing layout
      </span>
      <span className="text-fg-muted">
        {eff?.layoutKind.kind ? kindLabel(eff.layoutKind) : 'Default Layout'} · <span className="mono text-fg">{edit.preset || 'unsaved'}</span>
      </span>
      <span className={cn('tabular-nums', n > MAX_PANES ? 'text-error' : 'text-fg-subtle')}>
        {n}/{MAX_PANES} panes
      </span>
      {issues.length > 0 ? (
        <span className="flex min-w-0 items-center gap-1 truncate text-error">
          <CircleAlert className="size-3.5 shrink-0" />
          <span className="truncate">
            {issues.length === 1 ? `${issues[0].where}: ${issues[0].message}` : `${issues.length} problems: ${issues[0].where}: ${issues[0].message}`}
          </span>
        </span>
      ) : (
        <span className="flex items-center gap-1 text-ok">
          <Check className="size-3.5" /> valid
        </span>
      )}
      <span className="flex-1" />
      <span className="hidden items-center gap-2 text-2xs text-fg-muted xl:flex">
        <KeyHint k="Tab">focus</KeyHint>
        <KeyHint k="⌥ ←→↑↓">resize</KeyHint>
        <KeyHint k="⇧ ←→↑↓">move</KeyHint>
      </span>
      <button type="button" className="rounded-md px-2 py-1 text-fg-muted hover:bg-bg-muted hover:text-fg" onClick={() => cancelEdit(tab.id)}>
        Discard <span className="text-fg-subtle">Esc</span>
      </button>
      <button
        type="button"
        disabled={issues.length > 0}
        className="rounded-md bg-accent px-2.5 py-1 font-medium text-accent-fg hover:opacity-90 disabled:opacity-40"
        onClick={() => void commitEdit(tab.id)}
      >
        Done <span className="opacity-70">↵</span>
      </button>
    </div>
  )
}

// ---------- pickers ----------

/** Positions a popover over the focused Pane (fixed, clamped to the viewport). */
function useAnchor(paneId: string, width: number) {
  const [pos, setPos] = useState<{ left: number; top: number; maxH: number } | null>(null)
  useLayoutEffect(() => {
    const place = () => {
      const el = document.querySelector<HTMLElement>(`[data-layout-pane="${CSS.escape(paneId)}"]`)
      if (!el) return
      const r = el.getBoundingClientRect()
      const left = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), window.innerWidth - width - 8)
      const top = Math.max(8, Math.min(r.top + 40, window.innerHeight - 260))
      setPos({ left, top, maxH: Math.max(220, window.innerHeight - top - 48) })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [paneId, width])
  return pos
}

function Popover({ paneId, width, children, label }: { paneId: string; width: number; children: ReactNode; label: string }) {
  const pos = useAnchor(paneId, width)
  if (!pos) return null
  return createPortal(
    <div
      role="dialog"
      aria-label={label}
      className="fixed z-50 overflow-hidden rounded-lg border border-border bg-bg-elevated shadow-pop animate-pop-in"
      style={{ left: pos.left, top: pos.top, width, maxHeight: pos.maxH }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  )
}

const listCls =
  'max-h-[min(340px,50vh)] overflow-y-auto p-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-fg-subtle [&_[cmdk-group-heading]]:uppercase'
const itemCls = 'flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-[13px] data-[selected=true]:bg-bg-muted'
const inputCls = 'h-9 w-full border-b border-border bg-transparent px-3 text-[13px] outline-none placeholder:text-fg-subtle'

function PickerHost({ tab, edit, eff }: { tab: Tab; edit: LayoutEdit; eff: EffectiveLayout | undefined }) {
  const pane = findPane(edit.root, edit.focus)
  // The picker is modal over the edit keys; its own list handles ↑↓ / Enter / typing.
  const scope = `layout-picker:${tab.id}`
  useScope(scope, LEVEL.panel + 6, true, true)
  if (!pane || !edit.picker) return null
  const close = (cancelFresh: boolean) =>
    upd(tab.id, (e) => {
      const fresh = e.picker?.type === 'view' && e.picker.fresh
      if (cancelFresh && fresh) {
        const list = leaves(e.root)
        const i = list.findIndex((x) => x.id === e.focus)
        return { picker: null, root: remove(e.root, e.focus), focus: list[i - 1]?.id ?? list[0]?.id ?? '' }
      }
      return { picker: null }
    })
  if (edit.picker.type === 'view') return <ViewPicker tab={tab} pane={pane} edit={edit} eff={eff} scope={scope} onClose={close} fresh={!!edit.picker.fresh} />
  if (edit.picker.type === 'source') return <SourcePicker tab={tab} pane={pane} edit={edit} scope={scope} onClose={() => close(false)} />
  return <ColumnPicker tab={tab} pane={pane} edit={edit} eff={eff} scope={scope} onClose={() => close(false)} />
}

function PickerKeys({ scope, onEscape }: { scope: string; onEscape: () => void }) {
  useKeys(scope, [{ keys: ['escape'], description: 'Close the picker', group: 'Edit layout', inInput: true, handler: onEscape }])
  return null
}

function ViewPicker({ tab, pane, edit, eff, scope, onClose, fresh }: { tab: Tab; pane: LayoutPane; edit: LayoutEdit; eff: EffectiveLayout | undefined; scope: string; onClose: (cancelFresh: boolean) => void; fresh: boolean }) {
  const relations = useCluster((s) => s.relations)
  const from = inputKind(edit.root, pane.id, eff?.layoutKind.kind ? eff.layoutKind : tab.primary.kind, relations)
  useEffect(() => {
    if (from) void loadRelations(from)
  }, [from])
  const infos = from ? relations[kindKey(from)] : undefined
  const rels = infos ? infos.map((r) => r.name) : ALL_RELATIONS
  const current = pane.view === 'relation' ? `relation:${pane.relation}` : pane.view
  const pick = (view: ViewName, relation = '') => {
    upd(tab.id, (e) => {
      let root = setView(e.root, pane.id, view, relation)
      let focus = e.focus
      if (fresh) {
        // A just-split Pane takes an id named after its view.
        const id = newPaneId(remove(root, pane.id), view === 'relation' ? relation : view)
        root = updatePane(root, pane.id, { id })
        focus = id
      }
      return { root, focus, picker: null }
    })
  }
  const fromLabel = from ? kindLabel(from, false) : 'the source'
  const views: ViewName[] = ['containers', 'logs', 'yaml', 'describe', 'graph', 'metrics']
  return (
    <Popover paneId={pane.id} width={320} label="Choose the Pane View">
      <PickerKeys scope={scope} onEscape={() => onClose(true)} />
      <Command loop label="Pane View" defaultValue={current}>
        <Command.Input data-autofocus autoFocus placeholder={fresh ? 'View for the new Pane…' : 'Pane View…'} className={inputCls} />
        <Command.List className={listCls}>
          <Command.Empty className="py-4 text-center text-xs text-fg-muted">No view matches</Command.Empty>
          <Command.Group heading="Views">
            {views.map((v) => (
              <Command.Item key={v} value={v} keywords={[VIEW_LABEL[v], VIEW_HELP[v]]} onSelect={() => pick(v)} className={itemCls}>
                <span className="flex w-3.5 justify-center text-accent">{current === v && <Check className="size-3.5" />}</span>
                <span>{VIEW_LABEL[v]}</span>
                <span className="ml-auto truncate text-2xs text-fg-subtle">{VIEW_HELP[v]}</span>
              </Command.Item>
            ))}
          </Command.Group>
          <Command.Group heading={`Relations of ${fromLabel}`}>
            {rels.map((r) => (
              <Command.Item key={r} value={`relation:${r}`} keywords={[relationTitle(r, infos), 'relation', 'table']} onSelect={() => pick('relation', r)} className={itemCls}>
                <span className="flex w-3.5 justify-center text-accent">{current === `relation:${r}` && <Check className="size-3.5" />}</span>
                <span>{relationTitle(r, infos)}</span>
                <span className="mono ml-auto text-2xs text-fg-subtle">{r}</span>
              </Command.Item>
            ))}
          </Command.Group>
        </Command.List>
        <PickerFooter>
          <Kbd>↵</Kbd> pick <Kbd>Esc</Kbd> {fresh ? 'cancel the split' : 'close'}
        </PickerFooter>
      </Command>
    </Popover>
  )
}

function PickerFooter({ children }: { children: ReactNode }) {
  return <div className="flex items-center gap-1 border-t border-border bg-bg-subtle px-3 py-1.5 text-2xs text-fg-subtle">{children}</div>
}

function SourcePicker({ tab, pane, edit, scope, onClose }: { tab: Tab; pane: LayoutPane; edit: LayoutEdit; scope: string; onClose: () => void }) {
  const relations = useCluster((s) => s.relations)
  const root = edit.root
  const def = effectiveSource(setSource(root, pane.id, ''), pane.id)
  const defPane = def ? findPane(root, def) : undefined
  const label = (p: LayoutPane) => `${paneTitle(p, relations[kindKey(POD)], 'Primary Pane')}`
  const options = leaves(root).filter((p) => p.id !== pane.id && isTableView(p.view))
  const pick = (source: string) => upd(tab.id, (e) => ({ root: setSource(e.root, pane.id, source), picker: null }))
  return (
    <Popover paneId={pane.id} width={300} label="Choose the source">
      <PickerKeys scope={scope} onEscape={onClose} />
      <Command loop label="Source" defaultValue={pane.source || '__default'}>
        <Command.Input data-autofocus autoFocus placeholder="Follow which Pane?" className={inputCls} />
        <Command.List className={listCls}>
          <Command.Item value="__default" keywords={['default', 'nearest']} onSelect={() => pick('')} className={itemCls}>
            <span className="flex w-3.5 justify-center text-accent">{!pane.source && <Check className="size-3.5" />}</span>
            <span>Default</span>
            <span className="ml-auto truncate text-2xs text-fg-subtle">nearest table: {defPane ? label(defPane) : '—'}</span>
          </Command.Item>
          <Command.Group heading="Panes">
            {options.map((p) => {
              const cycle = validate(setSource(root, pane.id, p.id)).some((i) => i.message.startsWith('sources form a cycle'))
              return (
                <Command.Item key={p.id} value={p.id} keywords={[label(p)]} onSelect={() => pick(p.id)} className={itemCls}>
                  <span className="flex w-3.5 justify-center text-accent">{pane.source === p.id && <Check className="size-3.5" />}</span>
                  <span>{label(p)}</span>
                  <span className="mono text-2xs text-fg-subtle">#{p.id}</span>
                  {cycle && <span className="ml-auto text-2xs text-error">cycle</span>}
                </Command.Item>
              )
            })}
          </Command.Group>
        </Command.List>
        <PickerFooter>
          <span>A containers source gives logs its container.</span>
        </PickerFooter>
      </Command>
    </Popover>
  )
}

function ColumnPicker({ tab, pane, edit, eff, scope, onClose }: { tab: Tab; pane: LayoutPane; edit: LayoutEdit; eff: EffectiveLayout | undefined; scope: string; onClose: () => void }) {
  const relations = useCluster((s) => s.relations)
  // Layout columns come from the home Context's kinds.
  const kinds = useCluster((s) => s.kinds[scopeOf(tab).home])
  const kindId = staticKind(edit.root, pane.id, eff?.layoutKind.kind ? eff.layoutKind : tab.primary.kind, relations)
  const kind: Kind | undefined = kindId ? kinds?.find((k) => sameKind(k, kindId)) : undefined
  const from = inputKind(edit.root, pane.id, eff?.layoutKind.kind ? eff.layoutKind : tab.primary.kind, relations)
  const extra = pane.view === 'relation' ? relationColumns(relations, from, pane.relation) : undefined
  const available = useMemo(() => availableColumns(kind, { mixedKinds: !kind, extra }), [kind, extra])
  const [original] = useState(edit.root)
  const ticked = pane.columns.length ? pane.columns.filter((k) => available.some((a) => a.key === k)) : available.filter((a) => a.key !== 'kind' && a.key !== 'namespace').map((a) => a.key)
  const order = [...ticked, ...available.map((a) => a.key).filter((k) => !ticked.includes(k))]
  const [cursor, setCursor] = useState(0)
  const filterRef = useRef<HTMLInputElement>(null)
  const title = (k: string) => available.find((a) => a.key === k)?.title ?? k

  const write = (cols: string[]) => upd(tab.id, (e) => ({ root: setColumns(e.root, pane.id, cols) }))
  const toggle = (k: string) => {
    if (k === 'name') return
    const next = ticked.includes(k) ? ticked.filter((x) => x !== k) : order.filter((x) => x === k || ticked.includes(x))
    write(next)
  }
  const reorder = (d: number) => {
    const k = order[cursor]
    if (!ticked.includes(k)) return
    const i = ticked.indexOf(k)
    const j = i + d
    if (j < 0 || j >= ticked.length) return
    const next = [...ticked]
    ;[next[i], next[j]] = [next[j], next[i]]
    write(next)
    setCursor(cursor + d)
  }
  const sortBy = (k: string) => upd(tab.id, (e) => ({ root: setSort(e.root, pane.id, { column: k, desc: pane.sort?.column === k ? !pane.sort.desc : false }) }))

  useKeys(scope, [
    { keys: ['arrowdown', 'j'], description: 'Next column', group: 'Columns', handler: () => setCursor((c) => Math.min(order.length - 1, c + 1)) },
    { keys: ['arrowup', 'k'], description: 'Previous column', group: 'Columns', handler: () => setCursor((c) => Math.max(0, c - 1)) },
    { keys: [' ', 'x'], description: 'Tick / untick', group: 'Columns', handler: () => toggle(order[cursor]) },
    { keys: ['shift+arrowdown', 'J'], description: 'Move the column down', group: 'Columns', handler: () => reorder(1) },
    { keys: ['shift+arrowup', 'K'], description: 'Move the column up', group: 'Columns', handler: () => reorder(-1) },
    { keys: ['s'], description: 'Sort by this column (again: reverse)', group: 'Columns', handler: () => sortBy(order[cursor]) },
    { keys: ['/', 'f'], description: 'Default filter', group: 'Columns', handler: () => filterRef.current?.focus() },
    { keys: ['r'], description: 'Reset to the kind’s columns', group: 'Columns', handler: () => write([]) },
    { keys: ['enter'], description: 'Done', group: 'Columns', inInput: true, handler: onClose },
    {
      keys: ['escape'],
      description: 'Cancel',
      group: 'Columns',
      inInput: true,
      handler: () => {
        if (document.activeElement === filterRef.current) {
          filterRef.current?.blur()
          return
        }
        upd(tab.id, () => ({ root: original, picker: null }))
      },
    },
  ])

  return (
    <Popover paneId={pane.id} width={340} label="Columns">
      <div className="flex h-9 items-center gap-2 border-b border-border px-3 text-[13px]">
        <Columns3 className="size-3.5 text-fg-subtle" />
        <span className="font-semibold">Columns</span>
        <span className="truncate text-xs text-fg-subtle">{kind ? kindLabel(kind) : paneTitle(pane)}</span>
        <span className="flex-1" />
        <span className="text-2xs text-fg-subtle tabular-nums">
          {ticked.length}/{available.length}
        </span>
      </div>
      <div className="max-h-[min(320px,45vh)] overflow-y-auto p-1" role="listbox" aria-label="Columns">
        {order.map((k, i) => {
          const on = ticked.includes(k)
          const sorted = pane.sort?.column === k
          return (
            <div
              key={k}
              role="option"
              aria-selected={i === cursor}
              aria-checked={on}
              className={cn('flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-[13px]', i === cursor ? 'bg-bg-muted' : 'hover:bg-row-hover', !on && 'text-fg-muted')}
              onMouseDown={() => setCursor(i)}
              onClick={() => toggle(k)}
            >
              <span className={cn('flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border', on ? 'border-accent bg-accent text-accent-fg' : 'border-border-strong', k === 'name' && 'opacity-60')}>
                {on && <Check className="size-2.5" strokeWidth={3} />}
              </span>
              <span className="truncate">{title(k)}</span>
              <span className="mono text-2xs text-fg-subtle">{k}</span>
              <span className="flex-1" />
              <button
                type="button"
                tabIndex={-1}
                title="Sort by this column"
                className={cn('rounded p-0.5 hover:bg-border', sorted ? 'text-accent' : 'text-fg-subtle opacity-0 group-hover:opacity-100', i === cursor && 'opacity-100')}
                onClick={(e) => {
                  e.stopPropagation()
                  sortBy(k)
                }}
              >
                {sorted && pane.sort?.desc ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />}
              </button>
            </div>
          )
        })}
      </div>
      <div className="border-t border-border px-3 py-2">
        <label className="flex h-7 items-center gap-1.5 rounded-md border border-border px-2 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent-soft">
          <Search className="size-3 text-fg-subtle" />
          <input
            ref={filterRef}
            value={pane.filter}
            spellCheck={false}
            placeholder="Default filter (name or label=value)"
            className="mono h-full min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:font-sans placeholder:text-fg-subtle"
            onChange={(e) => upd(tab.id, (x) => ({ root: setFilter(x.root, pane.id, e.target.value) }))}
          />
        </label>
      </div>
      <PickerFooter>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <KeyHint k="Space">tick</KeyHint>
          <KeyHint k="⇧↑↓">reorder</KeyHint>
          <KeyHint k="s">sort</KeyHint>
          <KeyHint k="/">filter</KeyHint>
          <KeyHint k="↵">done</KeyHint>
        </span>
      </PickerFooter>
    </Popover>
  )
}
