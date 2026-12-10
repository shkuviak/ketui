import { describe, expect, it } from 'vitest'
import { POD } from '@/lib/k8s'
import type { DockPane } from '@/store/tabs'
import { dockKindOf } from './dockKinds'

const target = { context: 'staging', uid: 'u1', name: 'api-7f9c', namespace: 'payments', kind: POD }
const ref2 = { ...target, uid: 'u2', name: 'api-8x1d' }

const label = (p: DockPane) => `${dockKindOf(p).verb} ${dockKindOf(p).title(p)}`

describe('dock pane kinds', () => {
  it('titles each kind of pane from its own options', () => {
    expect(label({ id: '1', type: 'logs', target, opts: { container: '*' } })).toBe('logs api-7f9c · all')
    expect(label({ id: '1', type: 'logs', target, opts: { container: '', pod: 'api-1', refs: [ref2] } })).toBe('logs api-7f9c +1 · api-1')
    expect(label({ id: '1', type: 'exec', target, opts: { container: 'app' } })).toBe('shell api-7f9c')
    expect(label({ id: '1', type: 'debug', target, opts: { container: 'debugger-x', debug: { image: 'busybox', of: 'node/w1', throwaway: true } } })).toBe('debug node/w1')
    expect(label({ id: '1', type: 'command', target, opts: { runs: ['r1', 'r2'], label: 'Reconcile', commandId: 'flux-reconcile' } })).toBe('run Reconcile · api-7f9c +1')
    expect(label({ id: '1', type: 'yaml', target, opts: { decode: true } })).toBe('yaml api-7f9c')
  })

  it('shows the resource title bar while loading only for panes without their own header', () => {
    expect(dockKindOf({ id: '1', type: 'yaml', target, opts: {} }).titleBar).toBe(true)
    expect(dockKindOf({ id: '1', type: 'logs', target, opts: {} }).titleBar).toBe(false)
    expect(dockKindOf({ id: '1', type: 'debug', target, opts: { container: 'd', debug: { image: 'i', of: 'pod/x', throwaway: false } } }).titleBar).toBe(false)
  })
})
