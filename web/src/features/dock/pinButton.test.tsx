import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Dock } from './Dock'
import { newTabState, tabActions, useTabs } from '@/store/tabs'

vi.mock('./dockKinds', () => ({ dockKindOf: () => ({ component: () => null, title: (p: { target: { name: string } }) => p.target.name }) }))

const target = (name: string) => ({ context: 'staging', uid: name, name, namespace: 'payments', kind: { group: '', version: 'v1', kind: 'Pod' } })
const tab = () => useTabs.getState().tabs[0]
const describePod = (name: string) => tabActions.openDock(tab().id, { type: 'describe', target: target(name), opts: {} }, { preview: true })
const Current = () => (
  <TooltipProvider>
    <Dock tab={useTabs((s) => s.tabs[0])} active />
  </TooltipProvider>
)

beforeEach(() => tabActions.hydrate([newTabState('staging', ['payments'])], null))
afterEach(cleanup)

it('the pin button of a preview tab keeps it open next to the following one', () => {
  describePod('a')
  tabActions.toggleDockMinimized(tab().id, true)
  render(<Current />)
  const pin = screen.getByRole('button', { name: 'Keep open' })
  fireEvent.mouseDown(pin)
  fireEvent.click(pin)
  expect(tab().dock.minimized).toBe(true) // pinning doesn't unfold the dock
  expect(screen.queryByRole('button', { name: 'Keep open' })).toBeNull()

  describePod('b')
  expect(tab().dock.panes.map((p) => p.target.name)).toEqual(['a', 'b'])
})
