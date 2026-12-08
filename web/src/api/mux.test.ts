import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMuxFetch, Frame, RPC_SUBPROTOCOL } from './mux'

interface Sent {
  type: number
  id: number
  payload: Uint8Array
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static acceptProtocol = true
  binaryType = 'blob'
  protocol = ''
  readyState = 0
  sent: Sent[] = []
  onopen: ((ev: Event) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = 1
    this.protocol = FakeWebSocket.acceptProtocol ? RPC_SUBPROTOCOL : ''
    this.onopen?.(new Event('open'))
  }

  send(data: Uint8Array) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    this.sent.push({ type: data[0], id: view.getUint32(1), payload: data.slice(5) })
  }

  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.(new CloseEvent('close'))
  }

  /** Delivers a server frame. */
  push(type: number, id: number, payload: Uint8Array | string = new Uint8Array()) {
    const p = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload
    const buf = new ArrayBuffer(5 + p.length)
    const out = new Uint8Array(buf)
    out[0] = type
    new DataView(buf).setUint32(1, id)
    out.set(p, 5)
    this.onmessage?.(new MessageEvent('message', { data: buf }))
  }

  headers(id: number, status = 200, headers: Record<string, string[]> = { 'content-type': ['application/proto'] }) {
    this.push(Frame.Headers, id, JSON.stringify({ status, headers }))
  }

  framesFor(id: number) {
    return this.sent.filter((f) => f.id === id)
  }
}

const URL_HELLO = `${location.origin}/ketui.v1.SystemService/Hello`
const flush = () => new Promise((r) => setTimeout(r, 0))

function setup() {
  FakeWebSocket.instances = []
  FakeWebSocket.acceptProtocol = true
  const fallback = vi.fn(async () => new Response('fallback'))
  const f = createMuxFetch({ url: 'ws://test/ws/rpc', WebSocket: FakeWebSocket as unknown as typeof WebSocket, fallback })
  return { f, fallback }
}

/** Starts a call and opens the socket; returns the pending response and the socket. */
async function start(f: typeof fetch, init: RequestInit = {}) {
  const res = f(URL_HELLO, { method: 'POST', body: new Uint8Array([1, 2, 3]), headers: { 'Content-Type': 'application/proto' }, ...init })
  await flush()
  const ws = FakeWebSocket.instances.at(-1)!
  if (ws.readyState === 0) ws.open()
  await flush()
  return { res, ws }
}

afterEach(() => vi.useRealTimers())

describe('muxFetch', () => {
  it('frames a request and builds a streaming Response', async () => {
    const { f } = setup()
    const { res, ws } = await start(f)
    expect(ws.url).toBe('ws://test/ws/rpc')
    expect(ws.protocols).toBe(RPC_SUBPROTOCOL)
    const [open, data, end] = ws.sent
    expect(open.type).toBe(Frame.Open)
    expect(JSON.parse(new TextDecoder().decode(open.payload))).toEqual({
      method: 'POST',
      path: '/ketui.v1.SystemService/Hello',
      headers: { 'content-type': ['application/proto'] },
    })
    expect(data).toMatchObject({ type: Frame.Data, id: open.id })
    expect([...data.payload]).toEqual([1, 2, 3])
    expect(end).toMatchObject({ type: Frame.End, id: open.id })

    ws.headers(open.id, 200, { 'content-type': ['application/proto'], 'trailer-x': ['1'] })
    const r = await res
    expect(r.status).toBe(200)
    expect(r.headers.get('trailer-x')).toBe('1')
    ws.push(Frame.RespData, open.id, new Uint8Array([9, 8]))
    ws.push(Frame.RespData, open.id, new Uint8Array([7]))
    ws.push(Frame.RespEnd, open.id)
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([9, 8, 7])
  })

  it('multiplexes concurrent calls over one socket', async () => {
    const { f } = setup()
    const calls = Array.from({ length: 12 }, () => f(URL_HELLO, { method: 'POST', body: new Uint8Array() }))
    await flush()
    expect(FakeWebSocket.instances).toHaveLength(1)
    const ws = FakeWebSocket.instances[0]
    ws.open()
    await flush()
    const ids = ws.sent.filter((s) => s.type === Frame.Open).map((s) => s.id)
    expect(new Set(ids).size).toBe(12)
    // Answer in reverse order: each call gets its own body.
    for (const id of [...ids].reverse()) {
      ws.headers(id)
      ws.push(Frame.RespData, id, new TextEncoder().encode(`r${id}`))
      ws.push(Frame.RespEnd, id)
    }
    const bodies = await Promise.all(calls.map(async (c) => (await c).text()))
    expect(bodies).toEqual(ids.map((id) => `r${id}`))
  })

  it('maps HTTP error statuses and ERROR frames', async () => {
    const { f } = setup()
    const a = await start(f)
    const id = a.ws.sent[0].id
    a.ws.headers(id, 404, { 'content-type': ['application/json'] })
    a.ws.push(Frame.RespData, id, '{"code":"not_found"}')
    a.ws.push(Frame.RespEnd, id)
    const r = await a.res
    expect(r.status).toBe(404)
    expect(await r.json()).toEqual({ code: 'not_found' })

    const b = f(URL_HELLO, { method: 'POST', body: new Uint8Array() })
    await flush()
    const id2 = a.ws.sent.at(-1)!.id
    a.ws.push(Frame.Error, id2, 'too many concurrent streams')
    await expect(b).rejects.toThrow(/too many concurrent streams/)
  })

  it('cancels on abort, before and after headers', async () => {
    const { f } = setup()
    const ac = new AbortController()
    const a = await start(f, { signal: ac.signal })
    const id = a.ws.sent[0].id
    ac.abort()
    await expect(a.res).rejects.toMatchObject({ name: 'AbortError' })
    expect(a.ws.framesFor(id).at(-1)?.type).toBe(Frame.Cancel)
    // Late frames for the cancelled stream are ignored.
    a.ws.headers(id)

    const ac2 = new AbortController()
    const p = f(URL_HELLO, { method: 'POST', body: new Uint8Array(), signal: ac2.signal })
    await flush()
    const id2 = a.ws.sent.at(-1)!.id
    a.ws.headers(id2)
    const r = await p
    const reader = r.body!.getReader()
    a.ws.push(Frame.RespData, id2, new Uint8Array([1]))
    expect((await reader.read()).value).toEqual(new Uint8Array([1]))
    ac2.abort()
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' })
    expect(a.ws.framesFor(id2).at(-1)?.type).toBe(Frame.Cancel)

    // Already aborted: nothing is sent.
    const before = a.ws.sent.length
    await expect(f(URL_HELLO, { method: 'POST', body: new Uint8Array(), signal: AbortSignal.abort() })).rejects.toBeDefined()
    expect(a.ws.sent.length).toBe(before)
  })

  it('sends CANCEL when the body is cancelled', async () => {
    const { f } = setup()
    const a = await start(f)
    const id = a.ws.sent[0].id
    a.ws.headers(id)
    await (await a.res).body!.cancel()
    expect(a.ws.framesFor(id).at(-1)?.type).toBe(Frame.Cancel)
  })

  it('errors every in-flight stream when the socket drops, then reconnects', async () => {
    const { f } = setup()
    const a = await start(f)
    const id = a.ws.sent[0].id
    a.ws.headers(id)
    const reader = (await a.res).body!.getReader()
    const pending = f(URL_HELLO, { method: 'POST', body: new Uint8Array() })
    await flush()
    a.ws.close()
    await expect(reader.read()).rejects.toThrow(/connection lost/)
    await expect(pending).rejects.toThrow(/connection lost/)

    const b = await start(f)
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(b.ws).not.toBe(a.ws)
    const id2 = b.ws.sent[0].id
    b.ws.headers(id2)
    b.ws.push(Frame.RespEnd, id2)
    expect((await b.res).status).toBe(200)
  })

  it('falls back to fetch when the socket cannot be opened', async () => {
    const { f, fallback } = setup()
    const p = f(URL_HELLO, { method: 'POST', body: new Uint8Array() })
    await flush()
    FakeWebSocket.instances[0].close() // refused before open
    expect(await (await p).text()).toBe('fallback')
    // Within the retry window no new socket is attempted.
    await f(URL_HELLO, { method: 'POST', body: new Uint8Array() })
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(fallback).toHaveBeenCalledTimes(2)
  })

  it('falls back when the subprotocol is not accepted, and for non-API URLs', async () => {
    const { f, fallback } = setup()
    FakeWebSocket.acceptProtocol = false
    const p = f(URL_HELLO, { method: 'POST', body: new Uint8Array() })
    await flush()
    FakeWebSocket.instances[0].open()
    await p
    expect(fallback).toHaveBeenCalledTimes(1)
    await f(`${location.origin}/assets/x.js`)
    expect(fallback).toHaveBeenCalledTimes(2)
  })

  it('splits large bodies into frames', async () => {
    const { f } = setup()
    const big = new Uint8Array(600 * 1024).fill(7)
    const { ws } = await start(f, { body: big })
    const data = ws.sent.filter((s) => s.type === Frame.Data)
    expect(data.length).toBe(3)
    expect(data.reduce((n, d) => n + d.payload.length, 0)).toBe(big.length)
  })
})
