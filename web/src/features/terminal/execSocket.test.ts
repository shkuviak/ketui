import { describe, expect, it } from 'vitest'
import { CH_STATUS, CH_STDOUT, decodeFrame, encodeResize, encodeStdin, execUrl } from './execSocket'

const dec = new TextDecoder()

describe('exec framing (§4.3)', () => {
  it('encodes stdin on channel 0', () => {
    const f = encodeStdin('ls\r')
    expect(f[0]).toBe(0)
    expect(dec.decode(f.subarray(1))).toBe('ls\r')
  })

  it('encodes resize on channel 4 as JSON', () => {
    const f = encodeResize(120, 40)
    expect(f[0]).toBe(4)
    expect(JSON.parse(dec.decode(f.subarray(1)))).toEqual({ cols: 120, rows: 40 })
  })

  it('decodes stdout frames', () => {
    const buf = new Uint8Array([CH_STDOUT, 104, 105])
    const f = decodeFrame(buf.buffer)
    expect(f && 'data' in f && f.channel === CH_STDOUT && dec.decode(f.data)).toBe('hi')
  })

  it('decodes status frames', () => {
    const json = new TextEncoder().encode(JSON.stringify({ exitCode: 137, error: 'pod terminated' }))
    const buf = new Uint8Array(json.length + 1)
    buf[0] = CH_STATUS
    buf.set(json, 1)
    expect(decodeFrame(buf)).toEqual({ channel: CH_STATUS, status: { exitCode: 137, error: 'pod terminated' } })
  })

  it('tolerates empty and malformed frames', () => {
    expect(decodeFrame(new Uint8Array())).toBeNull()
    expect(decodeFrame(new Uint8Array([CH_STATUS, 123]))).toEqual({ channel: CH_STATUS, status: { error: 'malformed status frame' } })
  })

  it('builds the URL with an encoded command and confirm', () => {
    const url = execUrl(
      { context: 'prod-eu', namespace: 'payments', pod: 'api-1', container: 'app', command: ['sh', '-c', 'echo hi'], confirm: 'api-1' },
      { protocol: 'http:', host: '127.0.0.1:7787' },
    )
    const u = new URL(url)
    expect(u.protocol).toBe('ws:')
    expect(u.pathname).toBe('/ws/exec')
    expect(JSON.parse(u.searchParams.get('cmd') ?? '')).toEqual(['sh', '-c', 'echo hi'])
    expect(u.searchParams.get('confirm')).toBe('api-1')
    expect(execUrl({ context: 'c', namespace: 'n', pod: 'p' }, { protocol: 'https:', host: 'h' })).toMatch(/^wss:.*container=&?$|^wss:/)
    expect(new URL(execUrl({ context: 'c', namespace: 'n', pod: 'p' }, { protocol: 'http:', host: 'h' })).searchParams.has('cmd')).toBe(false)
  })
})
