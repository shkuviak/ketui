import { Trash2 } from 'lucide-react'
import { api } from '@/api/client'
import { ui } from '@/store/ui'
import { mutation, type BulkCopy } from '../mutation'
import type { ActionDef } from '../types'

export const del: ActionDef = {
  id: 'delete',
  keys: ['ctrl+d'],
  label: 'Delete',
  mutating: true,
  run: ({ tab, target }) => ui.dialog({ type: 'delete', tabId: tab.id, target }),
  bulk: ({ tab, sels }) => ui.dialog({ type: 'bulk', tabId: tab.id, action: 'delete', targets: sels.map((sel) => ({ sel })), skipped: [] }),
}

export const deletion = mutation({
  verb: 'Delete',
  done: 'Deleted',
  send: (ref, confirmName) => api().resources.delete({ ref, confirmName }),
  outcome: (_, t) => ({ description: t.namespace ? `in ${t.namespace}` : undefined }),
})

export const deletionCopy: BulkCopy = {
  noun: 'resource',
  icon: Trash2,
  tone: 'error',
  subtitle: () => 'Each is deleted with foreground propagation: dependents are removed first.',
  only: 'deletable',
}
