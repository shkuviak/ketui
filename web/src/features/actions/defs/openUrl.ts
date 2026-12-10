import { toast } from 'sonner'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { openUrl as openInBrowser } from '@/lib/openUrl'
import { Capability } from '@/store/capabilities'
import type { SelRef } from '@/store/tabs'
import { ui } from '@/store/ui'
import { refFromSel } from '../navigate'
import type { ActionDef } from '../types'

/** Ingresses and HTTPRoutes (user-specs US-7.13): open the URL it serves; several URLs: pick one. */
export const openUrl: ActionDef = {
  id: 'open-url',
  keys: ['o'],
  label: 'Open URL',
  mutating: false,
  needs: Capability.OPEN_URL,
  run: ({ target }) => void openServedUrl(target),
}

/**
 * The Backend works out the URLs a resource serves (an HTTPRoute's depend on its Gateways); one
 * opens right away, several open a picker.
 */
export async function openServedUrl(target: SelRef) {
  try {
    const { urls, reason } = await api().urls.listURLs({ ref: refFromSel(target) })
    if (urls.length === 1) openInBrowser(urls[0])
    else if (urls.length > 1) ui.open({ type: 'urls', title: `${target.name}: open URL`, urls })
    else toast.warning(`No URL to open for ${target.name}`, { description: reason })
  } catch (e) {
    toast.error(`Cannot list the URLs of ${target.name}`, { description: errorMessage(e) })
  }
}
