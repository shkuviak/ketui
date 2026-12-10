import { Capability } from '@/store/capabilities'
import { beginPortForward } from '@/features/portforward/portforward'
import type { ActionDef } from '../types'

/** Exec-like: refused in read-only Contexts, type-the-name in Protected ones (user-specs §17). */
export const portForward: ActionDef = {
  id: 'port-forward',
  keys: ['F'],
  label: 'Port-forward',
  mutating: true,
  needs: Capability.PORT_FORWARD,
  run: ({ tab, target }) => void beginPortForward(tab, target),
}
