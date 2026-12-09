/**
 * The Layout in effect for a Tab and kind (technical-specs §8.4.1) and the Tab-level Layout
 * actions: presets, drafts, Save / Save as / Revert / Delete, and edit mode.
 */
import { create } from '@bufbuild/protobuf'
import { toast } from 'sonner'
import { LayoutPresetSchema, type Layout, type LayoutNode, type LayoutPreset } from '@/gen/ketui/v1/services_pb'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { kindKey, kindLabel, toKindRef, type KindId } from '@/lib/k8s'
import { useCluster } from '@/store/cluster'
import { tabActions, useTabs, type Tab } from '@/store/tabs'
import { isProblems } from '@/features/problems/problems'
import { isPortForwards } from '@/features/portforward/portforward'
import { isTimeline } from '@/features/timeline/timeline'
import { equalTrees, findPane, issueText, leaves, mkPane, primaryPane, validate, validatePresetName } from './tree'

export interface EffectiveLayout {
  /** kindKey of the resource kind (drafts and chosen presets are keyed by it). */
  kindKey: string
  /** Kind of the Layout record in effect: the resource kind, or the default Layout ({}) when it has none. */
  layoutKind: KindId
  presets: LayoutPreset[]
  /** Name of the preset in effect ("" while Layouts haven't loaded). */
  preset: string
  presetObj?: LayoutPreset
  root: LayoutNode
  /** The Tab has unsaved tweaks (a draft) for this preset. */
  modified: boolean
}

/** Tab key of a Pane (selection, focus, filters): `primary` for the Primary Pane, else its id. */
export function paneKey(p: { id: string; view: string }): string {
  if (p.view === 'primary') return 'primary'
  return p.id === 'primary' || p.id === 'dock' ? `~${p.id}` : p.id
}

/** The Pane of a Tab key. */
export function paneByKey(root: LayoutNode, key: string) {
  return leaves(root).find((p) => paneKey(p) === key)
}

const FALLBACK = mkPane({ id: 'main', view: 'primary' })

/** Layout record for a kind: exact match, else the default Layout (empty kind). */
export function layoutRecord(layouts: Layout[], kind: KindId): Layout | undefined {
  return layouts.find((l) => l.kind?.kind && l.kind.kind === kind.kind && (l.kind.group ?? '') === kind.group) ?? layouts.find((l) => !l.kind?.kind)
}

/** The Layout in effect: the Tab's draft, else the chosen preset, else the first preset. */
export function resolveLayout(layouts: Layout[], tab: Pick<Tab, 'presets' | 'drafts'>, kind: KindId): EffectiveLayout {
  const key = kindKey(kind)
  const rec = layoutRecord(layouts, kind)
  const presets = rec?.presets ?? []
  const chosen = tab.presets[key]
  const presetObj = presets.find((p) => p.name === chosen) ?? presets[0]
  const preset = presetObj?.name ?? ''
  const draft = tab.drafts[key]
  const layoutKind: KindId = rec?.kind?.kind ? { group: rec.kind.group, version: rec.kind.version, kind: rec.kind.kind } : { group: '', version: '', kind: '' }
  if (draft && draft.preset === preset) return { kindKey: key, layoutKind, presets, preset, presetObj, root: draft.root, modified: true }
  return { kindKey: key, layoutKind, presets, preset, presetObj, root: presetObj?.root ?? FALLBACK, modified: false }
}

/** Kind whose Layout a Tab shows: the Primary Pane's kind, or in the Problems and Timeline views the selected resource's kind. */
export function tabLayoutKind(tab: Tab): KindId | undefined {
  if (isProblems(tab.primary.kind) || isTimeline(tab.primary.kind)) return tab.selection.primary?.kind
  if (isPortForwards(tab.primary.kind)) return undefined // a single list, no Layout
  return tab.primary.kind
}

function getTab(tabId: string): Tab | undefined {
  return useTabs.getState().tabs.find((t) => t.id === tabId)
}

export function currentLayout(tab: Tab): EffectiveLayout | undefined {
  const kind = tabLayoutKind(tab)
  return kind ? resolveLayout(useCluster.getState().layouts, tab, kind) : undefined
}

/** Kind text for messages: "Deployments", or "the default Layout". */
function layoutName(eff: EffectiveLayout): string {
  return eff.layoutKind.kind ? kindLabel(eff.layoutKind) : 'the default Layout'
}

/**
 * Applies a Tab tweak (splitter drag, sort click…) to the Layout in effect: in edit mode to the
 * edited copy, otherwise to the Tab's draft. A draft equal to its preset is dropped.
 */
export function tweakLayout(tabId: string, fn: (root: LayoutNode) => LayoutNode) {
  const tab = getTab(tabId)
  if (!tab) return
  const eff = currentLayout(tab)
  if (!eff) return
  if (tab.edit && tab.edit.kindKey === eff.kindKey) {
    tabActions.updateEdit(tabId, (e) => ({ root: fn(e.root) }))
    return
  }
  const next = fn(eff.root)
  if (equalTrees(next, eff.root)) return
  commitDraft(tabId, eff, next)
}

function commitDraft(tabId: string, eff: EffectiveLayout, root: LayoutNode) {
  if (eff.presetObj?.root && equalTrees(root, eff.presetObj.root)) tabActions.setDraft(tabId, eff.kindKey, null)
  else tabActions.setDraft(tabId, eff.kindKey, { preset: eff.preset, root })
}

// ---------- presets ----------

/** Alt+L: next preset of the current kind. */
export function cyclePreset(tabId: string, delta = 1) {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff || eff.presets.length < 2) {
    if (eff) toast.message(`${layoutName(eff)} ${eff.presets.length ? 'has only one preset' : 'has no presets'}`)
    return
  }
  const i = Math.max(0, eff.presets.findIndex((p) => p.name === eff.preset))
  choosePreset(tabId, eff.presets[(i + delta + eff.presets.length) % eff.presets.length].name)
}

export function choosePreset(tabId: string, name: string) {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff) return
  if (!eff.presets.some((p) => p.name === name)) {
    toast.error(`No preset “${name}” for ${layoutName(eff)}`)
    return
  }
  if (tab.edit) tabActions.setEdit(tabId, null)
  tabActions.setPreset(tabId, eff.kindKey, name)
  focusExisting(tabId)
}

/** After the tree changed, keep focus on a Pane that still exists. */
function focusExisting(tabId: string) {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff || tab.focus === 'primary' || tab.focus === 'dock') return
  if (!paneByKey(eff.root, tab.focus)) tabActions.focus(tabId, 'primary')
}

function presetRequest(eff: EffectiveLayout, name: string, root: LayoutNode) {
  return { kind: toKindRef(eff.layoutKind), preset: create(LayoutPresetSchema, { name, root }) }
}

function checkTree(name: string, root: LayoutNode): boolean {
  const issues = validate(root)
  if (!issues.length) return true
  toast.error(`Can't save preset “${name}”`, { description: issueText(issues[0]) })
  return false
}

/** Save: overwrite the current preset with the Tab's version, for every Tab. */
export async function savePreset(tabId: string): Promise<boolean> {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff || !eff.preset) return false
  const root = tab.edit ? tab.edit.root : eff.root
  if (!checkTree(eff.preset, root)) return false
  try {
    await api().state.saveLayoutPreset({ ...presetRequest(eff, eff.preset, root), create: false })
    applySaved(tabId, eff, eff.preset)
    toast.success(`Saved preset “${eff.preset}” of ${layoutName(eff)}`)
    return true
  } catch (e) {
    toast.error(`Can't save preset “${eff.preset}”`, { description: errorMessage(e) })
    return false
  }
}

/** Save as new preset: creates `name` from the Tab's version and switches to it. */
export async function saveAsPreset(tabId: string, name: string): Promise<boolean> {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff) return false
  const bad = validatePresetName(name)
  if (bad) {
    toast.error('Invalid preset name', { description: bad })
    return false
  }
  const root = tab.edit ? tab.edit.root : eff.root
  if (!checkTree(name, root)) return false
  try {
    await api().state.saveLayoutPreset({ ...presetRequest(eff, name, root), create: true })
    applySaved(tabId, eff, name)
    toast.success(`Saved new preset “${name}” for ${layoutName(eff)}`)
    return true
  } catch (e) {
    toast.error(`Can't save preset “${name}”`, { description: errorMessage(e) })
    return false
  }
}

function applySaved(tabId: string, eff: EffectiveLayout, name: string) {
  tabActions.setEdit(tabId, null)
  tabActions.setDraft(tabId, eff.kindKey, null)
  tabActions.setPreset(tabId, eff.kindKey, name)
}

/** Revert: drop the Tab's tweaks (and any edit in progress). */
export function revertLayout(tabId: string) {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff) return
  tabActions.setEdit(tabId, null)
  tabActions.setDraft(tabId, eff.kindKey, null)
  focusExisting(tabId)
}

/** Delete preset: user presets only; an overridden built-in goes back to its built-in version. */
export async function deletePreset(tabId: string): Promise<boolean> {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff || !eff.presetObj) return false
  const p = eff.presetObj
  if (p.builtin) {
    toast.error(`“${p.name}” is a built-in preset and can't be deleted`)
    return false
  }
  try {
    await api().state.deleteLayoutPreset({ kind: toKindRef(eff.layoutKind), name: p.name })
    tabActions.setEdit(tabId, null)
    tabActions.setDraft(tabId, eff.kindKey, null)
    toast.success(p.overridden ? `Preset “${p.name}” is back to its built-in version` : `Deleted preset “${p.name}”`)
    focusExisting(tabId)
    return true
  } catch (e) {
    toast.error(`Can't delete preset “${p.name}”`, { description: errorMessage(e) })
    return false
  }
}

// ---------- edit mode ----------

/** Ctrl+L / `:layout edit`: edit a copy of the Layout in effect. */
export function startEdit(tabId: string) {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab || !eff) {
    if (tab && isPortForwards(tab.primary.kind)) toast.message('The port-forward list has no Layout')
    else toast.message('Select a problem first: the Problems view uses its resource’s Layout')
    return
  }
  if (tab.edit) return
  const focus = paneByKey(eff.root, tab.focus)?.id ?? primaryPane(eff.root)?.id ?? leaves(eff.root)[0]?.id ?? ''
  tabActions.setEdit(tabId, { kindKey: eff.kindKey, preset: eff.preset, root: eff.root, focus, picker: null, drag: null })
}

/** Enter: keep the edited Layout for this Tab (as its draft). Refused while it is invalid. */
export function commitEdit(tabId: string): boolean {
  const tab = getTab(tabId)
  const eff = tab && currentLayout(tab)
  if (!tab?.edit || !eff) return false
  const issues = validate(tab.edit.root)
  if (issues.length) {
    toast.error('Fix the Layout first', { description: issueText(issues[0]) })
    return false
  }
  const { root, focus } = tab.edit
  tabActions.setEdit(tabId, null)
  commitDraft(tabId, eff, root)
  const p = findPane(root, focus)
  tabActions.focus(tabId, p ? paneKey(p) : 'primary')
  return true
}

/** Esc: discard the edit. */
export function cancelEdit(tabId: string) {
  tabActions.setEdit(tabId, null)
  focusExisting(tabId)
}
