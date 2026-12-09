/**
 * Exec over WebSocket (technical-specs §4.3).
 *
 * GET /ws/exec?context=&namespace=&pod=&container=&cmd=<JSON array>&confirm=<name>&attach=1
 * (attach=1: attach to a debug container's own process instead of running cmd)
 * subprotocol `ketui.exec.v1`, binary frames, first byte = channel:
 *   client → server: 0 stdin, 4 resize {"cols","rows"}
 *   server → client: 1 stdout, 3 status {"exitCode","error"} (then the server closes)
 */

export const EXEC_PROTOCOL = 'ketui.exec.v1'

export const CH_STDIN = 0
export const CH_STDOUT = 1
export const CH_STATUS = 3
export const CH_RESIZE = 4

export interface ExecStatus {
  exitCode?: number
  error?: string
}

export interface ExecParams {
  context: string
  namespace: string
  pod: string
  container?: string
  /** Empty/undefined = Backend default shell (bash, else sh). */
  command?: string[]
  /** Pod name typed in a Protected Context. */
  confirm?: string
  /** Attach to the container's process (a debug container, US-9.3) instead of running a command. */
  attach?: boolean
}

export interface ExecConnection {
  send(data: string): void
  resize(cols: number, rows: number): void
  close(): void
  onOpen(cb: () => void): void
  onData(cb: (bytes: Uint8Array) => void): void
  onStatus(cb: (s: ExecStatus) => void): void
  onClose(cb: (reason: string) => void): void
}

const enc = new TextEncoder()
const dec = new TextDecoder()

function frame(channel: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 1)
  out[0] = channel
  out.set(payload, 1)
  return out
}

export function encodeStdin(data: string): Uint8Array {
  return frame(CH_STDIN, enc.encode(data))
}

export function encodeResize(cols: number, rows: number): Uint8Array {
  return frame(CH_RESIZE, enc.encode(JSON.stringify({ cols, rows })))
}

export type DecodedFrame = { channel: typeof CH_STDOUT; data: Uint8Array } | { channel: typeof CH_STATUS; status: ExecStatus } | { channel: number; data: Uint8Array }

export function decodeFrame(buf: ArrayBuffer | Uint8Array): DecodedFrame | null {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (bytes.length === 0) return null
  const channel = bytes[0]
  const data = bytes.subarray(1)
  if (channel === CH_STATUS) {
    let status: ExecStatus = {}
    try {
      const raw = JSON.parse(dec.decode(data)) as { exitCode?: unknown; error?: unknown }
      status = {
        exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : undefined,
        error: typeof raw.error === 'string' && raw.error ? raw.error : undefined,
      }
    } catch {
      status = { error: 'malformed status frame' }
    }
    return { channel: CH_STATUS, status }
  }
  return { channel, data }
}

export function execUrl(p: ExecParams, loc: { protocol: string; host: string } = location): string {
  const q = new URLSearchParams()
  q.set('context', p.context)
  q.set('namespace', p.namespace)
  q.set('pod', p.pod)
  q.set('container', p.container ?? '')
  if (p.command && p.command.length) q.set('cmd', JSON.stringify(p.command))
  if (p.confirm) q.set('confirm', p.confirm)
  if (p.attach) q.set('attach', '1')
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/ws/exec?${q.toString()}`
}

/** Opens a real exec session against the Backend. */
export function openExecSocket(p: ExecParams): ExecConnection {
  const ws = new WebSocket(execUrl(p), EXEC_PROTOCOL)
  ws.binaryType = 'arraybuffer'
  let onOpen: () => void = () => {}
  let onData: (b: Uint8Array) => void = () => {}
  let onStatus: (s: ExecStatus) => void = () => {}
  let onClose: (r: string) => void = () => {}
  const pending: Uint8Array[] = []
  const write = (f: Uint8Array) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(f)
    else if (ws.readyState === WebSocket.CONNECTING) pending.push(f)
  }
  ws.onopen = () => {
    for (const f of pending.splice(0)) ws.send(f)
    onOpen()
  }
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      onData(enc.encode(ev.data))
      return
    }
    const f = decodeFrame(ev.data as ArrayBuffer)
    if (!f) return
    if ('status' in f) onStatus(f.status)
    else if (f.channel === CH_STDOUT) onData(f.data)
  }
  ws.onclose = (ev) => onClose(ev.reason || (ev.code === 1000 ? '' : `connection closed (${ev.code})`))
  return {
    send: (d) => write(encodeStdin(d)),
    resize: (c, r) => write(encodeResize(c, r)),
    close: () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000)
    },
    onOpen: (cb) => {
      onOpen = cb
    },
    onData: (cb) => {
      onData = cb
    },
    onStatus: (cb) => {
      onStatus = cb
    },
    onClose: (cb) => {
      onClose = cb
    },
  }
}
