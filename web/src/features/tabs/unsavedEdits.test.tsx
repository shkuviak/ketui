import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Dock } from '@/features/dock/Dock'
import { holdsUnsaved } from '@/features/editor/unsaved'
import { newTabState, tabActions, useTabs } from '@/store/tabs'
import { closeTabWithConfirm, setTabContexts } from './tabCommands'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useTabs.setState({ tabs: [], activeId: null })
})

/** Everything the user can do that removes a dock pane. */
const waysOut: Array<[string, (tabId: string) => void]> = [
  ['closing the Tab', closeTabWithConfirm],
  ['switching its Context', (id) => setTabContexts(id, ['prod-eu'])],
  [
    'closing the pane',
    (id) => {
      const tab = useTabs.getState().tabs.find((t) => t.id === id)!
      render(
        <TooltipProvider>
          <Dock tab={tab} active />
        </TooltipProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    },
  ],
]

it.each(waysOut)('%s asks before losing an unsaved edit', (_name, leave) => {
  setTransport(createMockTransport())
  const t = newTabState('staging', ['payments'])
  tabActions.add(t)
  tabActions.openDock(t.id, { type: 'describe', target: { context: 'staging', uid: '', name: 'api', namespace: 'payments', kind: t.primary.kind }, opts: {} })
  const panes = () => useTabs.getState().tabs.find((x) => x.id === t.id)?.dock.panes ?? []
  const release = holdsUnsaved(panes()[0].id, () => true)
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

  leave(t.id)
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(panes()).toHaveLength(1)

  cleanup()
  confirm.mockReturnValue(true)
  leave(t.id)
  expect(panes()).toHaveLength(0)
  release()
})
