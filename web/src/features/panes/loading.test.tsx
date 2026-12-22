import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import type { Transport } from '@connectrpc/connect'
import { setTransport } from '@/api/client'
import { createMockTransport } from '@/api/mock'
import { ResourceService, WatchEvent_Type, WatchEventSchema, type WatchEvent } from '@/gen/ketui/v1/services_pb'
import type { Summary } from '@/gen/ketui/v1/types_pb'
import App from '@/app/App'
import { liveFeeds } from '@/store/feed'
import { initialFeedState } from '@/store/feedReducer'
import { newTabState, tabActions, useTabs } from '@/store/tabs'

/** The names of the pods that arrive first; the others wait for `finishLoading`. */
type FirstPage = (names: string[]) => string[]

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })

/**
 * The mock Backend while its cache loads: a kind Watch sends the first page, then stays there until
 * `finishLoading`. `discovery: false` never answers ListKinds.
 */
function loadingBackend(firstPage: FirstPage, { discovery = true } = {}) {
  let finishLoading = () => {}
  const loaded = new Promise<void>((resolve) => (finishLoading = resolve))
  const t = createMockTransport()

  async function* inTwoSteps(events: AsyncIterable<WatchEvent>): AsyncIterable<WatchEvent> {
    const all: Summary[] = []
    for await (const ev of events) {
      if (ev.type === WatchEvent_Type.ADDED && all.length === 0) {
        all.push(...ev.summaries)
        const early = new Set(firstPage(all.map((s) => s.ref!.name).sort(byName)))
        yield create(WatchEventSchema, { type: ev.type, summaries: all.filter((s) => early.has(s.ref!.name)) })
        await loaded
        yield create(WatchEventSchema, { type: ev.type, summaries: all.filter((s) => !early.has(s.ref!.name)) })
      } else yield ev
    }
  }

  const transport: Transport = {
    unary: (method, ...rest) => (!discovery && method.name === ResourceService.method.listKinds.name ? new Promise(() => {}) : t.unary(method, ...rest)),
    async stream(method, signal, timeoutMs, header, input, contextValues) {
      let isKindWatch = false
      async function* spy() {
        for await (const m of input) {
          isKindWatch = (m as { selector?: { case?: string } }).selector?.case === 'kind'
          yield m
        }
      }
      const res = await t.stream(method, signal, timeoutMs, header, spy(), contextValues)
      if (method.name !== ResourceService.method.watch.name || !isKindWatch) return res
      return { ...res, message: inTwoSteps(res.message as AsyncIterable<WatchEvent>) as unknown as typeof res.message }
    },
  }
  setTransport(transport)
  return { finishLoading: () => act(async () => finishLoading()) }
}

const primary = '[data-pane$=":primary"]'
const names = () => [...document.querySelectorAll(`${primary} [data-row-uid] .mono`)].map((e) => e.textContent)
const tab = () => useTabs.getState().tabs[0]
const cursor = () => tab().selection.primary?.name
const key = (k: string) => act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })))

/** Feeds outlive a Pane for a while: the ones of the last test start over, empty. */
function forgetFeeds() {
  for (const f of liveFeeds()) {
    f.stop()
    f.state = initialFeedState()
    f.start()
  }
}

async function open(kind?: { group: string; version: string; kind: string }) {
  act(forgetFeeds)
  act(() => tabActions.hydrate([newTabState('staging', ['payments'])], null))
  if (kind) act(() => tabActions.setPrimaryKind(tab().id, kind))
  render(<App />)
  await waitFor(() => expect(names().length).toBeGreaterThan(0), { timeout: 5000 })
}

const secondHalf: FirstPage = (all) => all.slice(Math.floor(all.length / 2))

describe('a Pane whose kind is still loading', () => {
  beforeEach(() => localStorage.clear())
  afterEach(cleanup)

  it('keeps the cursor on the first row while rows arrive above it', async () => {
    const backend = loadingBackend(secondHalf)
    await open()
    await waitFor(() => expect(cursor()).toBe(names()[0]))
    const early = names()[0]
    await backend.finishLoading()
    await waitFor(() => expect(names()[0]).not.toBe(early))
    await waitFor(() => expect(cursor()).toBe(names()[0]))
  }, 15_000)

  it('leaves the cursor on the resource the user moved to', async () => {
    const backend = loadingBackend(secondHalf)
    await open()
    await waitFor(() => expect(cursor()).toBe(names()[0]))
    const early = names()[0]
    key('j')
    await waitFor(() => expect(cursor()).toBe(names()[1]))
    const chosen = cursor()
    await backend.finishLoading()
    await waitFor(() => expect(names()[0]).not.toBe(early))
    expect(cursor()).toBe(chosen)
  }, 15_000)

  it('moves the cursor to a visible row when a filter hides its row', async () => {
    loadingBackend(secondHalf)
    await open()
    await waitFor(() => expect(cursor()).toBe(names()[0]))
    const last = names().at(-1)!
    act(() => tabActions.setFilter(tab().id, 'primary', last))
    await waitFor(() => expect(names()).toContain(last))
    await waitFor(() => expect(names()).toContain(cursor()))
  }, 15_000)

  it('waits for a resource asked by name that has not arrived', async () => {
    let missing = ''
    const backend = loadingBackend((all) => ((missing = all[0]), all.slice(1)))
    await open()
    act(() => tabActions.select(tab().id, 'primary', { context: 'staging', uid: '', name: missing, namespace: 'payments', kind: tab().primary.kind }))
    await act(() => new Promise((r) => setTimeout(r, 100)))
    expect(cursor()).toBe(missing)
    await backend.finishLoading()
    await waitFor(() => expect(tab().selection.primary?.uid).toBeTruthy())
    expect(cursor()).toBe(missing)
  }, 15_000)

  it('does not say that nothing matches a filter before every row is there', async () => {
    let late = ''
    const backend = loadingBackend((all) => ((late = all[0]), all.slice(-1)))
    await open()
    act(() => tabActions.setFilter(tab().id, 'primary', late))
    await waitFor(() => expect(names()).toEqual([]))
    expect(screen.queryByText(/No pods match/)).toBeNull()
    await backend.finishLoading()
    await waitFor(() => expect(names()).toContain(late))
  }, 15_000)

  it('does not say that a relation is empty while its rows wait for discovery', async () => {
    loadingBackend((all) => all, { discovery: false })
    await open({ group: 'batch', version: 'v1', kind: 'CronJob' })
    await waitFor(() => expect(screen.getAllByText('Owned').length).toBeGreaterThan(0))
    await act(() => new Promise((r) => setTimeout(r, 500)))
    expect(screen.queryByText('No owned')).toBeNull()
  }, 15_000)
})
