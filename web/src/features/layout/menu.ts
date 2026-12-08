import { kindLabel } from '@/lib/k8s'
import { ui } from '@/store/ui'
import type { Tab } from '@/store/tabs'
import type { PaletteItem } from '@/features/command-bar/rank'
import { choosePreset, currentLayout, deletePreset, revertLayout, saveAsPreset, savePreset, startEdit } from './state'

/**
 * The Layout menu as Command Bar entries (`:layout`, `:layout <preset>`, `:layout edit`,
 * `:layout save-as <name>`), user-specs §16.4–16.5.
 */
export function layoutPaletteItems(tab: Tab, arg: string | null): PaletteItem[] {
  const eff = currentLayout(tab)
  if (!eff) return []
  const inMenu = arg !== null
  const a = (arg ?? '').trim()
  const boost = (n: number) => (inMenu ? 4000 + n : 0)
  const kindText = eff.layoutKind.kind ? kindLabel(eff.layoutKind) : 'default Layout'
  const changed = eff.modified || !!tab.edit
  const item = (id: string, title: string, run: () => void, keywords: string[], extra = 0, hint?: string, subtitle?: string): PaletteItem => ({
    id: `layout:${id}`,
    group: 'Layout',
    title,
    subtitle,
    run,
    keywords: keywords.map((k) => `layout ${k}`),
    hint,
    boost: boost(extra),
  })
  const out: PaletteItem[] = [
    item('edit', 'Edit Layout…', () => startEdit(tab.id), ['edit', 'customise', 'customize'], a === 'edit' ? 3000 : 40, 'Ctrl L', kindText),
  ]
  if (eff.preset) {
    out.push(item('save', `Save preset “${eff.preset}”`, () => void savePreset(tab.id), ['save'], a === 'save' ? 3000 : changed ? 60 : 0, undefined, changed ? 'for every Tab' : 'no changes'))
  }
  const m = /^(?:save-as|save as|new)\s+(\S+)$/.exec(a)
  if (m) out.push(item('save-as-now', `Save as new preset “${m[1]}”`, () => void saveAsPreset(tab.id, m[1]), [`save-as ${m[1]}`, `new ${m[1]}`], 6000))
  else out.push(item('save-as', 'Save as new preset…', () => ui.open({ type: 'command', initial: ':layout save-as ' }), ['save as', 'save-as', 'new'], 30))
  if (changed) out.push(item('revert', `Revert to “${eff.preset}”`, () => revertLayout(tab.id), ['revert', 'discard', 'reset'], a === 'revert' ? 3000 : 50))
  const p = eff.presetObj
  if (p && !p.builtin) {
    out.push(item('delete', p.overridden ? `Reset “${p.name}” to built-in` : `Delete preset “${p.name}”`, () => void deletePreset(tab.id), ['delete', 'remove', 'reset'], a === 'delete' ? 3000 : 0))
  }
  for (const [i, pr] of eff.presets.entries()) {
    const cur = pr.name === eff.preset
    out.push(
      item(
        `preset:${pr.name}`,
        `Preset: ${pr.name}`,
        () => choosePreset(tab.id, pr.name),
        [pr.name, `preset ${pr.name}`],
        a === pr.name ? 5000 : 20 - i,
        cur ? 'current' : 'Alt L',
        [pr.builtin ? 'built-in' : pr.overridden ? 'built-in, overridden' : 'yours', cur && eff.modified ? 'modified' : ''].filter(Boolean).join(' · '),
      ),
    )
  }
  return out
}
