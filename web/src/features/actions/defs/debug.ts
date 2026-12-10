import { Capability } from '@/store/capabilities'
import { ui } from '@/store/ui'
import { containersOf } from '../helpers'
import type { ActionDef } from '../types'

/** Debug container (US-9.3): an ephemeral container in a Pod, a throwaway pod on a Node. */
export const debug: ActionDef = {
  id: 'debug',
  keys: ['b'],
  label: 'Debug container',
  mutating: true,
  needs: Capability.DEBUG,
  run: ({ tab, target, summary }) => {
    const namespace = tab.namespaces.length === 1 ? tab.namespaces[0] : 'default'
    ui.dialog({ type: 'debug', tabId: tab.id, target, containers: containersOf(summary), namespace })
  },
}
