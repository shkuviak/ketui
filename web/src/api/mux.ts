/**
 * A fetch-compatible function that tunnels Connect calls over ONE WebSocket (`/ws/rpc`,
 * subprotocol `ketui.rpc.v1`), so the UI's long-lived server streams don't exhaust the
 * browser's 6 HTTP/1.1 connections per host (technical-specs §4.4, ADR 0003).
 *
 * Frames are binary: `[type u8][stream id u32 BE][payload]`.
 * - client → server: OPEN (JSON `{method, path, headers}`), DATA (body bytes), END (body
 *   complete), CANCEL
 * - server → client: HEADERS (JSON `{status, headers}`), DATA, END (optional JSON
 *   `{trailers}`), ERROR (UTF-8 message)
 *
 * The Connect protocol carries everything connect-web reads in the status, headers and body
 * (unary trailers are `trailer-*` headers; stream trailers are in the end-of-stream envelope),
 * so END's trailers are not surfaced.
 */

export const RPC_SUBPROTOCOL = 'ketui.rpc.v1'

export const Frame = {
  Open: 0x01,
  Data: 0x02,
  End: 0x03,
  Cancel: 0x04,
  Headers: 0x11,
  RespData: 0x12,
  RespEnd: 0x13,
  Error: 0x14,
} as const

/** Largest request payload per DATA frame (the server caps frames at 1 MiB). */
const CHUNK = 256 * 1024
/** How long to wait for the socket to open before falling back to plain fetch. */
const OPEN_TIMEOUT_MS = 5000
/** After the socket failed to open, use plain fetch for this long before trying again. */
const RETRY_AFTER_MS = 3000

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304])

type Fetch = typeof globalThis.fetch

export interface MuxFetchOptions {
  /** WebSocket URL; default `ws(s)://<location.host>/ws/rpc`. */
  url?: string
  /** WebSocket constructor; default the global one. */
  WebSocket?: typeof WebSocket
  /** Used when the socket can't be opened or the request can't be tunnelled. */
  fallback?: Fetch
  now?: () => number
}

interface Pending {
  resolve: (r: Response) => void
  reject: (e: unknown) => void
  controller?: ReadableStreamDefaultController<Uint8Array>
  /** Detaches the abort listener. */
  cleanup: () => void
}

function frame(type: number, id: number, payload?: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + (payload?.length ?? 0))
  out[0] = type
  new DataView(out.buffer).setUint32(1, id)
  if (payload) out.set(payload, 5)
  return out
}

const enc = new TextEncoder()
const dec = new TextDecoder()

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

function toBytes(body: BodyInit | null | undefined): Uint8Array | null | undefined {
  if (body == null) return null
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  if (typeof body === 'string') return enc.encode(body)
  return undefined // not tunnellable (streams, FormData, Blob…)
}

const discard = { enqueue() {}, close() {}, error() {}, desiredSize: 0 } as unknown as ReadableStreamDefaultController<Uint8Array>

/** One open /ws/rpc socket and its streams. */
class MuxSocket {
  readonly streams = new Map<number, Pending>()
  private nextId = 1
  closed = false

  constructor(private readonly ws: WebSocket) {
    ws.binaryType = 'arraybuffer'
    ws.onmessage = (ev) => this.onMessage(ev.data)
    ws.onclose = () => this.fail(new TypeError('ketui: RPC connection lost'))
    ws.onerror = () => this.fail(new TypeError('ketui: RPC connection error'))
  }

  allocId() {
    const id = this.nextId
    this.nextId = this.nextId >= 0xffffffff ? 1 : this.nextId + 1
    return id
  }

  send(type: number, id: number, payload?: Uint8Array) {
    if (this.closed) return
    try {
      this.ws.send(frame(type, id, payload))
    } catch (e) {
      this.fail(e instanceof Error ? e : new TypeError(String(e)))
    }
  }

  /** Ends one stream locally (no frame is sent). */
  finish(id: number) {
    const p = this.streams.get(id)
    if (!p) return undefined
    this.streams.delete(id)
    p.cleanup()
    return p
  }

  /** The socket is gone: error every in-flight stream (the stores' retry logic reopens them). */
  fail(err: Error) {
    if (this.closed) return
    this.closed = true
    const all = [...this.streams.keys()]
    for (const id of all) {
      const p = this.finish(id)!
      if (p.controller) {
        try {
          p.controller.error(err)
        } catch {
          /* already closed */
        }
      } else p.reject(err)
    }
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }

  private onMessage(data: unknown) {
    if (!(data instanceof ArrayBuffer) || data.byteLength < 5) return
    const view = new DataView(data)
    const type = view.getUint8(0)
    const id = view.getUint32(1)
    const payload = new Uint8Array(data, 5)
    const p = this.streams.get(id)
    if (!p) return // cancelled or unknown
    switch (type) {
      case Frame.Headers: {
        if (p.controller) return
        let head: { status: number; headers?: Record<string, string[]> }
        try {
          head = JSON.parse(dec.decode(payload))
        } catch {
          this.finish(id)
          p.reject(new TypeError('ketui: bad HEADERS frame'))
          return
        }
        const headers = new Headers()
        for (const [k, vs] of Object.entries(head.headers ?? {})) {
          if (/^set-cookie2?$/i.test(k)) continue
          for (const v of vs) headers.append(k, v)
        }
        const nullBody = NULL_BODY_STATUS.has(head.status)
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({
          start: (c) => {
            controller = c
          },
          cancel: () => {
            if (this.finish(id)) this.send(Frame.Cancel, id)
          },
        })
        let res: Response
        try {
          res = new Response(nullBody ? null : body, { status: head.status, headers })
        } catch (e) {
          this.finish(id)
          this.send(Frame.Cancel, id)
          p.reject(e)
          return
        }
        // A null-body status has nothing to deliver; still consume frames until END.
        p.controller = nullBody ? discard : controller
        p.resolve(res)
        return
      }
      case Frame.RespData:
        // Copy: the payload is a view into the frame's buffer.
        p.controller?.enqueue(payload.slice())
        return
      case Frame.RespEnd:
        this.finish(id)
        if (p.controller) p.controller.close()
        else p.reject(new TypeError('ketui: stream ended without HEADERS'))
        return
      case Frame.Error: {
        this.finish(id)
        const err = new TypeError(`ketui: ${dec.decode(payload) || 'stream failed'}`)
        if (p.controller) p.controller.error(err)
        else p.reject(err)
        return
      }
    }
  }
}

export function createMuxFetch(opts: MuxFetchOptions = {}): Fetch {
  const fallback: Fetch = opts.fallback ?? ((input, init) => globalThis.fetch(input, init))
  const now = opts.now ?? Date.now
  let socket: MuxSocket | null = null
  let opening: Promise<MuxSocket | null> | null = null
  let failedAt = -Infinity

  function connect(): Promise<MuxSocket | null> {
    if (socket && !socket.closed) return Promise.resolve(socket)
    if (opening) return opening
    const WS = opts.WebSocket ?? globalThis.WebSocket
    if (!WS || now() - failedAt < RETRY_AFTER_MS) return Promise.resolve(null)
    const url = opts.url ?? `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/rpc`
    opening = new Promise<MuxSocket | null>((resolve) => {
      let ws: WebSocket
      try {
        ws = new WS(url, RPC_SUBPROTOCOL)
      } catch {
        resolve(null)
        return
      }
      const timer = setTimeout(() => done(false), OPEN_TIMEOUT_MS)
      function done(ok: boolean) {
        clearTimeout(timer)
        ws.onopen = ws.onerror = ws.onclose = null
        if (ok && ws.protocol === RPC_SUBPROTOCOL) {
          resolve(new MuxSocket(ws))
          return
        }
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        resolve(null)
      }
      ws.onopen = () => done(true)
      ws.onerror = () => done(false)
      ws.onclose = () => done(false)
    }).then((s) => {
      opening = null
      socket = s
      if (!s) failedAt = now()
      return s
    })
    return opening
  }

  return async function muxFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(href, location.href)
    const body = toBytes(init.body)
    if (url.origin !== location.origin || !url.pathname.startsWith('/ketui.v1.') || body === undefined || input instanceof Request) {
      return fallback(input, init)
    }
    const signal = init.signal ?? undefined
    if (signal?.aborted) throw abortReason(signal)

    const s = await connect()
    // Closed while this request awaited it: a stream registered now would never settle (close()
    // already failed the open ones), so take the plain fetch.
    if (!s || s.closed) return fallback(input, init)
    if (signal?.aborted) throw abortReason(signal)

    const headers: Record<string, string[]> = {}
    new Headers(init.headers).forEach((v, k) => {
      ;(headers[k] ??= []).push(v)
    })

    const id = s.allocId()
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        const p = s.finish(id)
        if (!p) return
        s.send(Frame.Cancel, id)
        const reason = abortReason(signal!)
        if (p.controller) {
          try {
            p.controller.error(reason)
          } catch {
            /* already closed */
          }
        } else p.reject(reason)
      }
      signal?.addEventListener('abort', onAbort)
      s.streams.set(id, { resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) })
      s.send(Frame.Open, id, enc.encode(JSON.stringify({ method: init.method ?? 'POST', path: url.pathname, headers })))
      if (body) for (let i = 0; i < body.length; i += CHUNK) s.send(Frame.Data, id, body.subarray(i, i + CHUNK))
      s.send(Frame.End, id)
    })
  }
}

let shared: Fetch | null = null

/** The app-wide muxing fetch (one socket per tab). */
export const muxFetch: Fetch = (input, init) => (shared ??= createMuxFetch())(input, init)
