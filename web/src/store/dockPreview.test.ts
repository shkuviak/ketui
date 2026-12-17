import { beforeEach, describe, expect, it } from 'vitest'
import { POD } from '@/lib/k8s'
import { newTabState, tabActions, useTabs, type SelRef } from './tabs'

const tab = () => useTabs.getState().tabs[0]
const sel = (name: string): SelRef => ({ context: 'staging', uid: `u-${name}`, name, namespace: 'payments', kind: POD })

beforeEach(() => {
  const t = newTabState('staging', ['payments'])
  useTabs.setState({ tabs: [t], activeId: t.id })
})

describe('dock preview panes (US-5.10)', () => {
  it('a preview replaces the previous preview of its type, in place; other types and pinned panes stay', () => {
    const id = tab().id
    tabActions.openDock(id, { type: 'yaml', target: sel('a'), opts: {} }, { preview: true })
    tabActions.openDock(id, { type: 'logs', target: sel('a'), opts: { container: '' } }, { preview: true })
    tabActions.openDock(id, { type: 'yaml', target: sel('b'), opts: {} }, { preview: true })
    expect(tab().dock.panes.map((p) => `${p.type}:${p.target.name}`)).toEqual(['yaml:b', 'logs:a'])
    expect(tab().dock.active).toBe(tab().dock.panes[0].id)

    tabActions.pinDock(id, tab().dock.panes[0].id)
    tabActions.openDock(id, { type: 'yaml', target: sel('c'), opts: {} }, { preview: true })
    expect(tab().dock.panes.map((p) => `${p.type}:${p.target.name}:${p.preview ? 'preview' : 'pinned'}`)).toEqual(['yaml:b:pinned', 'logs:a:preview', 'yaml:c:preview'])
  })

  it('a pane opened without preview (an edit, bulk logs) is never replaced', () => {
    const id = tab().id
    tabActions.openDock(id, { type: 'logs', target: sel('a'), opts: { container: '', refs: [sel('b')] } })
    tabActions.openDock(id, { type: 'logs', target: sel('c'), opts: { container: '' } }, { preview: true })
    expect(tab().dock.panes).toHaveLength(2)
  })
})
