import { toast } from 'sonner'
import { kubectlRef } from '@/lib/k8s'
import { copyText } from '@/lib/utils'
import { knownKinds, useCluster } from '@/store/cluster'
import { refFromSel } from '../navigate'
import { plural } from '../helpers'
import type { ActionDef } from '../types'

function copy(text: string, done: string, description?: string) {
  void copyText(text).then((ok) => (ok ? toast.success(done, { description }) : toast.error('Clipboard unavailable')))
}

export const copyName: ActionDef = {
  id: 'copy-name',
  keys: ['c'],
  label: 'Copy name',
  mutating: false,
  run: ({ target }) => copy(target.name, `Copied ${target.name}`),
  bulk: ({ sels }) => copy(sels.map((s) => s.name).join('\n'), `Copied ${plural(sels.length, 'name')}`),
}

export const copyRef: ActionDef = {
  id: 'copy-ref',
  keys: ['C'],
  label: 'Copy kubectl reference',
  mutating: false,
  run: ({ target }) => {
    const text = kubectlRef(knownKinds(useCluster.getState(), target.context) ?? [], refFromSel(target))
    copy(text, 'Copied kubectl reference', text)
  },
  bulk: ({ sels }) => {
    const state = useCluster.getState()
    copy(sels.map((s) => kubectlRef(knownKinds(state, s.context) ?? [], refFromSel(s))).join('\n'), `Copied ${plural(sels.length, 'kubectl reference')}`)
  },
}
