import { Capability } from '@/store/capabilities'
import { startShell } from '@/features/terminal/preflight'
import { containersOf } from '../helpers'
import type { ActionDef } from '../types'

export const shell: ActionDef = {
  id: 'shell',
  keys: ['s'],
  label: 'Shell',
  mutating: true,
  needs: Capability.EXEC,
  run: ({ tab, target, summary }) => void startShell(tab, target, false, containersOf(summary)),
}

export const shellChoose: ActionDef = {
  id: 'shell-choose',
  keys: ['S'],
  label: 'Shell (choose container / command)',
  mutating: true,
  needs: Capability.EXEC,
  run: ({ tab, target, summary }) => void startShell(tab, target, true, containersOf(summary)),
}
