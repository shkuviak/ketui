import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BackTrail } from './BackTrail'
import { newTabState, tabActions, useTabs, type Tab } from '@/store/tabs'

const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
const RS = { group: 'apps', version: 'v1', kind: 'ReplicaSet' }
const POD = { group: '', version: 'v1', kind: 'Pod' }
const sel = (name: string, kind = DEPLOY) => ({ context: 'staging', uid: 'u-' + name, name, namespace: 'payments', kind })
const tab = (): Tab => useTabs.getState().tabs.find((t) => t.id === useTabs.getState().activeId)!

describe('BackTrail (US-5.7)', () => {
  it('shows where Back leads and jumps several pages back', () => {
    tabActions.hydrate([], null)
    tabActions.add(newTabState('staging', ['payments'], DEPLOY))
    tabActions.select(tab().id, 'primary', sel('api'))
    tabActions.drillIn(tab().id, sel('api-7f9c', RS))
    tabActions.drillIn(tab().id, sel('api-7f9c-x2', POD))
    tabActions.setPrimaryKind(tab().id, { group: '', version: 'v1', kind: 'Service' }, { pushHistory: true })

    const { rerender } = render(<TooltipProvider><BackTrail tab={tab()} /></TooltipProvider>)
    // Three pages back: the oldest collapses, the last two are shown, the previous one with "‹".
    expect(screen.getByText('…')).toBeTruthy()
    expect(screen.getByText('ReplicaSets')).toBeTruthy()
    expect(screen.getByText('Pods')).toBeTruthy()
    expect(screen.queryByText('Deployments')).toBeNull()

    fireEvent.click(screen.getByText('ReplicaSets'))
    expect(tab().primary.kind.kind).toBe('ReplicaSet')
    expect(tab().selection.primary?.name).toBe('api-7f9c')
    expect(tab().history).toHaveLength(1)

    rerender(<TooltipProvider><BackTrail tab={tab()} /></TooltipProvider>)
    expect(screen.getByText('Deployments')).toBeTruthy()
    expect(screen.getByText('api')).toBeTruthy()
    fireEvent.click(screen.getByText('Deployments'))
    expect(tab().primary.kind.kind).toBe('Deployment')
    expect(tab().history).toHaveLength(0)

    rerender(<TooltipProvider><BackTrail tab={tab()} /></TooltipProvider>)
    expect(screen.queryByRole('navigation')).toBeNull()
  })
})
