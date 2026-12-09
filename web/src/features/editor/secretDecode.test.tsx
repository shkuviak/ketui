import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'

// Monaco doesn't run in jsdom: show the text it would hold.
vi.mock('@monaco-editor/react', () => ({
  default: (p: { defaultValue?: string }) => <pre data-testid="monaco">{p.defaultValue}</pre>,
  loader: { config: () => {} },
}))
vi.mock('./monaco', () => ({ editorOptions: {}, monaco: {}, setModelSchema: () => {}, clearModelSchema: () => {} }))

const SECRET = { group: '', version: 'v1', kind: 'Secret' }
const tab = () => useTabs.getState().tabs[0]

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

describe('Secret decode (US-7.10)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('`x` on a Secret row opens its YAML decoded; `x` in the pane shows base64 again', async () => {
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    if (tab().context !== 'staging') act(() => tabActions.setContext(tab().id, 'staging', ['payments']))
    act(() => tabActions.setPrimaryKind(tab().id, SECRET, { select: { context: tab().context, uid: '', name: 'api-secrets', namespace: 'payments', kind: SECRET } }))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    key('x')
    const view = await screen.findByTestId('monaco', {}, { timeout: 5000 })
    await waitFor(() => expect(view.textContent).toContain('DATABASE_URL: postgres://api:s3cr3t@ledger:5432/payments'), { timeout: 5000 })
    expect(screen.getByTestId('secret-keys').textContent).toContain('STRIPE_KEY')
    expect(screen.getByTestId('decode-toggle').getAttribute('aria-pressed')).toBe('true')

    act(() => screen.getByTestId('decode-toggle').click())
    await waitFor(() => expect(screen.getByTestId('monaco').textContent).toContain(`DATABASE_URL: ${btoa('postgres://api:s3cr3t@ledger:5432/payments')}`))
    expect(screen.queryByTestId('secret-keys')).toBeNull()
    expect(tab().dock.panes.find((p) => p.type === 'yaml')?.opts.decode).toBeUndefined()
  }, 20_000)
})
