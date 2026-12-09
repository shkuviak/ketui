import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { CommandSchema } from '@/gen/ketui/v1/commands_pb'
import { KindRefSchema } from '@/gen/ketui/v1/types_pb'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { appendOutput, commandsFor, commandsForAny, limiter, MAX_OUTPUT, useCommandRuns } from '@/store/commands'
import { tabActions, useTabs } from '@/store/tabs'
import { useUi } from '@/store/ui'
import App from '@/app/App'
import { previewArgv, shellQuote } from './run'

const KS = { group: 'kustomize.toolkit.fluxcd.io', version: 'v1', kind: 'Kustomization' }
const POD = { group: '', version: 'v1', kind: 'Pod' }

const cmd = (o: MessageInitShape<typeof CommandSchema>) =>
  create(CommandSchema, { id: 'x', label: 'X', command: 'x', mutating: true, available: true, output: 'dock', ...o })

describe('custom commands: helpers', () => {
  it('filters commands by kind, read-only Contexts and availability', () => {
    const reconcile = cmd({ id: 'flux-reconcile', builtin: true, kinds: [create(KindRefSchema, { group: KS.group, kind: KS.kind })] })
    const missingBuiltin = cmd({ id: 'flux-x', builtin: true, available: false, kinds: reconcile.kinds })
    const missingUser = cmd({ id: 'mine', available: false })
    const readOnlySafe = cmd({ id: 'events', mutating: false })
    const all = [reconcile, missingBuiltin, missingUser, readOnlySafe]
    expect(commandsFor(all, KS, false).map((c) => c.id)).toEqual(['flux-reconcile', 'mine', 'events'])
    expect(commandsFor(all, { ...KS, kind: 'kustomization' }, false).map((c) => c.id)).toContain('flux-reconcile')
    expect(commandsFor(all, POD, false).map((c) => c.id)).toEqual(['mine', 'events'])
    expect(commandsFor(all, KS, true).map((c) => c.id)).toEqual(['events'])
    expect(commandsForAny(all, [POD, KS], false).map((c) => c.id)).toEqual(['flux-reconcile', 'mine', 'events'])
    expect(commandsFor(all, undefined, false)).toEqual([])
  })

  it('previews and quotes the command line', () => {
    const c = cmd({ command: 'flux', args: ['reconcile', '{{.FluxKind}}', '{{ .Name }}', '-n', '{{.Namespace}}', '--context', '{{.Context}}'] })
    const argv = previewArgv(c, { context: 'dev', uid: '', name: 'apps', namespace: 'flux-system', kind: KS })
    expect(argv).toEqual(['flux', 'reconcile', 'kustomization', 'apps', '-n', 'flux-system', '--context', 'dev'])
    // Variables only the Backend knows stay as they are in the preview.
    expect(previewArgv(cmd({ args: ['{{.Kubeconfig}}'] }), { context: 'dev', uid: '', name: 'a', namespace: '', kind: POD })).toEqual(['x', '{{.Kubeconfig}}'])
    // APIVersion, and a conditional argument dropped for a cluster-scoped kind.
    const trace = cmd({ command: 'flux', args: ['trace', '{{.Name}}', '--api-version', '{{.APIVersion}}', '{{if .Namespace}}--namespace={{.Namespace}}{{end}}', ''] })
    expect(previewArgv(trace, { context: 'dev', uid: '', name: 'n1', namespace: '', kind: { group: '', version: 'v1', kind: 'Node' } })).toEqual(['flux', 'trace', 'n1', '--api-version', 'v1', ''])
    expect(previewArgv(trace, { context: 'dev', uid: '', name: 'api', namespace: 'payments', kind: { group: 'apps', version: 'v1', kind: 'Deployment' } })).toEqual([
      'flux', 'trace', 'api', '--api-version', 'apps/v1', '--namespace=payments', '',
    ])
    expect(shellQuote(['echo', 'a b', "it's", '', 'x=1'])).toBe(`echo 'a b' 'it'\\''s' '' x=1`)
  })

  it('merges output chunks and keeps the last MAX_OUTPUT characters', () => {
    let r = { output: [] as Array<{ text: string; stderr: boolean }>, dropped: 0 }
    r = appendOutput(r, { text: 'a', stderr: false })
    r = appendOutput(r, { text: 'b', stderr: false })
    r = appendOutput(r, { text: 'E', stderr: true })
    expect(r.output).toEqual([
      { text: 'ab', stderr: false },
      { text: 'E', stderr: true },
    ])
    r = appendOutput(r, { text: 'x'.repeat(MAX_OUTPUT), stderr: false })
    expect(r.output.reduce((n, c) => n + c.text.length, 0)).toBe(MAX_OUTPUT)
    expect(r.dropped).toBe(3)
    expect(r.output).toHaveLength(1)
  })

  it('limits how many runs start at once', async () => {
    const acquire = limiter(2)
    const order: string[] = []
    const r1 = await acquire()
    await acquire()
    const third = acquire().then((rel) => {
      order.push('third')
      return rel
    })
    await Promise.resolve()
    expect(order).toEqual([])
    r1()
    await third
    expect(order).toEqual(['third'])
  })
})

function key(k: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }))
  })
}

const tab = () => useTabs.getState().tabs[0]

async function openKustomization(context: string, name: string) {
  render(<App />)
  await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
  if (tab().context !== context) act(() => tabActions.setContext(tab().id, context, ['flux-system']))
  act(() => tabActions.setNamespaces(tab().id, ['flux-system']))
  act(() => tabActions.setPrimaryKind(tab().id, KS, { select: { context: tab().context, uid: '', name, namespace: 'flux-system', kind: KS } }))
  await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
}

describe('custom commands: flow (US-7.8)', () => {
  beforeAll(() => {
    localStorage.clear()
    setTransport(createMockTransport())
  })
  afterEach(() => {
    cleanup()
    useUi.setState({ overlay: null, dialog: null })
  })

  it('`.` lists the Flux commands; `s` suspends: output in the dock, row updated', async () => {
    await openKustomization('staging', 'infrastructure')
    await screen.findByTestId('run-hint', {}, { timeout: 5000 })

    key('.')
    const menu = await screen.findByRole('listbox', { name: 'Commands' })
    const items = within(menu).getAllByRole('option')
    expect(items.map((i) => i.getAttribute('data-command'))).toEqual(['flux-reconcile', 'flux-suspend', 'flux-resume', 'flux-tree', 'flux-events', 'flux-logs', 'flux-trace', 'kubectl-events'])
    expect(items[0]).toHaveTextContent('flux reconcile kustomization infrastructure -n flux-system --context staging --with-source')

    key('s')
    await waitFor(() => expect(useUi.getState().overlay).toBeNull())
    const pane = await screen.findByTestId('command-pane', {}, { timeout: 5000 })
    await within(pane).findByText(/✔ kustomization suspended/, {}, { timeout: 5000 })
    await waitFor(() => expect(pane.querySelector('[data-run-state]')?.getAttribute('data-run-state')).toBe('ok'), { timeout: 5000 })
    expect(within(pane).getByText(/flux suspend kustomization infrastructure -n flux-system --context staging/)).toBeTruthy()
    // The mock object really is suspended now: the row shows it.
    const grid = screen.getAllByRole('grid')[0]
    await waitFor(() => expect(within(grid).getAllByText('True').length).toBeGreaterThan(0), { timeout: 5000 })
    await within(grid).findByText('Suspended', {}, { timeout: 5000 })

    // Closing the dock pane forgets the run.
    const runs = Object.keys(useCommandRuns.getState().runs)
    expect(runs).toHaveLength(1)
    act(() => tabActions.closeDock(tab().id, tab().dock.panes.find((p) => p.type === 'command')!.id))
    expect(useCommandRuns.getState().runs[runs[0]]).toBeUndefined()
  }, 20_000)

  it('`. m` traces a Deployment to its Kustomization, without confirmation (read-only command)', async () => {
    const DEPLOY = { group: 'apps', version: 'v1', kind: 'Deployment' }
    render(<App />)
    await waitFor(() => expect(useTabs.getState().hydrated).toBe(true), { timeout: 5000 })
    if (tab().context !== 'staging') act(() => tabActions.setContext(tab().id, 'staging', ['payments']))
    act(() => tabActions.setNamespaces(tab().id, ['payments']))
    act(() => tabActions.setPrimaryKind(tab().id, DEPLOY, { select: { context: tab().context, uid: '', name: 'api', namespace: 'payments', kind: DEPLOY } }))
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy(), { timeout: 5000 })
    key('.')
    await screen.findByRole('listbox', { name: 'Commands' })
    key('m')
    const pane = await screen.findByTestId('command-pane', {}, { timeout: 5000 })
    await within(pane).findByText(/Kustomization: apps/, {}, { timeout: 5000 })
    expect(within(pane).getByText(/flux trace api --kind Deployment --api-version apps\/v1 --namespace=payments --context staging/)).toBeTruthy()
    expect(useUi.getState().dialog).toBeNull()
  }, 20_000)

  it('a mutating command in a Protected Context asks for the name first', async () => {
    await openKustomization('prod-eu', 'flux-system')
    key('.')
    await screen.findByRole('listbox', { name: 'Commands' })
    key('r')
    await waitFor(() => expect(useUi.getState().dialog?.type).toBe('run-command'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByTestId('run-preview')).toHaveTextContent('--context prod-eu')
    const button = within(dialog).getByRole('button', { name: 'Reconcile' })
    expect(button).toBeDisabled()
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'flux-system' } })
    expect(button).toBeEnabled()
    fireEvent.click(button)
    const pane = await screen.findByTestId('command-pane', {}, { timeout: 5000 })
    await within(pane).findByText(/✔ applied revision/, {}, { timeout: 8000 })
  }, 20_000)
})
