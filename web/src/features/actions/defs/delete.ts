import { toast } from 'sonner'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { ui } from '@/store/ui'
import { refFromSel } from '../navigate'
import { label } from '../helpers'
import type { ActionDef } from '../types'
import type { SelRef } from '@/store/tabs'

export const del: ActionDef = {
  id: 'delete',
  keys: ['ctrl+d'],
  label: 'Delete',
  mutating: true,
  run: ({ tab, target }) => ui.dialog({ type: 'delete', tabId: tab.id, target }),
  bulk: ({ tab, sels }) => ui.dialog({ type: 'bulk', tabId: tab.id, action: 'delete', targets: sels.map((sel) => ({ sel })), skipped: [] }),
}

/** Deletes one resource, once confirmed (DeleteDialog). */
export async function doDelete(target: SelRef, confirmName: string) {
  try {
    await api().resources.delete({ ref: refFromSel(target), confirmName })
    toast.success(`Deleted ${label(target)}`, { description: target.namespace ? `in ${target.namespace}` : undefined })
    return true
  } catch (e) {
    toast.error(`Delete ${label(target)} failed`, { description: errorMessage(e) })
    return false
  }
}
