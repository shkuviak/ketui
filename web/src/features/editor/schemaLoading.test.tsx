import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { act } from 'react'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { ResourceService } from '@/gen/ketui/v1/services_pb'
import { tabActions, useTabs } from '@/store/tabs'
import App from '@/app/App'

vi.mock('@monaco-editor/react', () => ({
  default: (p: { defaultValue?: string }) => <pre data-testid="monaco">{p.defaultValue}</pre>,
  loader: { config: () => {} },
}))
vi.mock('./monaco', () => ({ editorOptions: {}, monaco: {}, setModelSchema: () => {}, clearModelSchema: () => {} }))

afterEach(cleanup)

const SECRET = { group: '', version: 'v1', kind: 'Secret' }

it('shows the YAML while the schema of the kind is still loading, and asks for it with the docs only', async () => {
  localStorage.clear()
  const t = createMockTransport()
  let asked = 0
  setTransport({
    ...t,
    unary: (method, ...rest) => {
      if (method.name !== ResourceService.method.getSchema.name) return t.unary(method, ...rest)
      asked++
      return new Promise(() => {})
    },
  })
  render(<App />)
  await vi.waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
  const tab = () => useTabs.getState().tabs[0]
  act(() => tabActions.setContext(tab().id, 'staging', ['payments']))
  act(() => tabActions.setPrimaryKind(tab().id, SECRET))
  await vi.waitFor(() => expect(tab().selection.primary?.uid && tab().selection.primary?.kind.kind).toBe('Secret'), { timeout: 5000 })
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', bubbles: true, cancelable: true }))
  })
  expect((await screen.findByTestId('monaco', {}, { timeout: 5000 })).textContent).toContain('kind: Secret')
  expect(asked).toBe(0)
  act(() => screen.getByTestId('docs-toggle').click())
  expect(await screen.findByText('Loading the schema…')).toBeTruthy()
  expect(asked).toBe(1)
})
