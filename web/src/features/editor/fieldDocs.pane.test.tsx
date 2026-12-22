import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'

// Monaco doesn't run in jsdom: show the text it would hold. Without an editor the cursor is at
// the top, so the docs start at the kind.
vi.mock('@monaco-editor/react', () => ({
  default: (p: { defaultValue?: string }) => <pre data-testid="monaco">{p.defaultValue}</pre>,
  loader: { config: () => {} },
}))
vi.mock('./monaco', () => ({ editorOptions: {}, monaco: {}, setModelSchema: () => {}, clearModelSchema: () => {} }))

const DEPLOYMENT = { group: 'apps', version: 'v1', kind: 'Deployment' }
const tab = () => useTabs.getState().tabs[0]

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

describe('Field docs (US-7.12)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('the YAML pane shows the kind’s docs and browses its fields; Shift+K closes them', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    if (tab().context !== 'staging') act(() => tabActions.setContext(tab().id, 'staging', ['payments']))
    act(() => tabActions.setPrimaryKind(tab().id, DEPLOYMENT, { select: { context: tab().context, uid: '', name: 'api', namespace: 'payments', kind: DEPLOYMENT } }))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    key('y')
    await screen.findByTestId('monaco', {}, { timeout: 5000 })

    act(() => screen.getByTestId('docs-toggle').click())
    const panel = await screen.findByTestId('field-docs')
    expect(tab().dock.panes.find((p) => p.type === 'yaml')?.opts.docs).toBe(true)
    expect((await within(panel).findByTestId('field-docs-title')).textContent).toContain('Deployment')
    expect(within(panel).getByTestId('field-docs-description').textContent).toMatch(/^Deployment enables declarative updates/)

    act(() => within(within(panel).getByTestId('field-docs-fields')).getByText('spec').click())
    expect(within(panel).getByTestId('field-docs-title').textContent).toContain('spec<Object>')
    expect(within(panel).getAllByText('required')).toHaveLength(2) // selector and template
    act(() => within(within(panel).getByTestId('field-docs-fields')).getByText('template').click())
    act(() => within(within(panel).getByTestId('field-docs-fields')).getByText('spec').click())
    act(() => within(within(panel).getByTestId('field-docs-fields')).getByText('containers').click())
    expect(within(panel).getByTestId('field-docs-title').textContent).toContain('containers<[]Object>')
    act(() => within(within(panel).getByTestId('field-docs-fields')).getByText('imagePullPolicy').click())
    expect(panel.textContent).toContain('kubectl explain deployment.spec.template.spec.containers.imagePullPolicy')
    expect(panel.textContent).toContain('IfNotPresent')

    // Breadcrumb back to the kind.
    act(() => within(within(panel).getByRole('navigation', { name: 'Field path' })).getByText('Deployment').click())
    expect(within(panel).getByTestId('field-docs-description').textContent).toMatch(/^Deployment enables/)

    key('K', { shiftKey: true })
    await waitFor(() => expect(screen.queryByTestId('field-docs')).toBeNull())
    expect(tab().dock.panes.find((p) => p.type === 'yaml')?.opts.docs).toBeUndefined()
  }, 20_000)
})
