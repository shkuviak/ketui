import { Capability } from '@/store/capabilities'
import { sameSel, tabActions } from '@/store/tabs'
import { openDock } from '../helpers'
import type { ActionDef } from '../types'

export const yaml: ActionDef = { id: 'yaml', keys: ['y'], label: 'View YAML', mutating: false, run: ({ tab, target }) => openDock(tab, { type: 'yaml', target, opts: {} }, { preview: true }) }

/** A Secret's YAML with `data` decoded (US-7.10). */
export const decode: ActionDef = {
  id: 'decode',
  keys: ['x'],
  label: 'View decoded Secret',
  mutating: false,
  needs: Capability.DECODE,
  run: ({ tab, target }) => openDock(tab, { type: 'yaml', target, opts: { decode: true } }, { preview: true }),
}

export const describe: ActionDef = { id: 'describe', keys: ['d'], label: 'Describe', mutating: false, run: ({ tab, target }) => openDock(tab, { type: 'describe', target, opts: {} }, { preview: true }) }

export const edit: ActionDef = { id: 'edit', keys: ['e'], label: 'Edit YAML', mutating: true, run: ({ tab, target }) => openDock(tab, { type: 'edit', target, opts: {} }) }

/** Opens the Graph Pane on the resource; on the resource it already shows, closes it. */
export const graph: ActionDef = {
  id: 'graph',
  keys: ['g'],
  label: 'Toggle Graph',
  mutating: false,
  run: ({ tab, target }) => {
    const existing = tab.dock.panes.find((p) => p.type === 'graph')
    if (existing && sameSel(existing.target, target)) {
      tabActions.closeDock(tab.id, existing.id)
      return
    }
    tabActions.openDock(tab.id, { type: 'graph', target, opts: {} }, { replaceSameType: true })
  },
}
