import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { base64Bytes, decodeDataYaml, decodeValue } from './dataDecode'

const b64 = (s: string) => btoa(s)

const SECRET = `apiVersion: v1
kind: Secret
metadata:
  name: api-secrets
  namespace: payments
type: Opaque
data:
  DATABASE_URL: ${b64('postgres://api:pw@db:5432/payments')}
  ca.crt: ${b64('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n')}
  blob: ${btoa(String.fromCharCode(0, 1, 2, 255))}
  broken: not*base64
  empty: ""
`

describe('Secret data decode (US-7.10)', () => {
  it('decodes text, keeps multi-line values as block scalars and the rest of the YAML', () => {
    const d = decodeDataYaml(SECRET)!
    const obj = parse(d.yaml)
    expect(obj.metadata.name).toBe('api-secrets')
    expect(obj.type).toBe('Opaque')
    expect(obj.data.DATABASE_URL).toBe('postgres://api:pw@db:5432/payments')
    expect(obj.data['ca.crt']).toBe('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n')
    expect(d.yaml).toContain('ca.crt: |')
    expect(obj.data.empty).toBe('')
    expect(d.yaml).toContain('# decoded by KETUI')
  })

  it('shows binary values as a placeholder and invalid ones as stored', () => {
    const d = decodeDataYaml(SECRET)!
    const obj = parse(d.yaml)
    expect(obj.data.blob).toBe('<binary, 4 bytes>')
    expect(obj.data.broken).toBe('not*base64')
    expect(d.yaml).toContain('not valid base64')
    const keys = Object.fromEntries(d.keys.map((k) => [k.key, k]))
    expect(keys.blob).toMatchObject({ binary: true, bytes: 4, raw: btoa(String.fromCharCode(0, 1, 2, 255)) })
    expect(keys.broken.invalid).toBe(true)
    expect(keys.DATABASE_URL).toMatchObject({ binary: false, invalid: false, bytes: 34 })
  })

  it('is null without a data map', () => {
    expect(decodeDataYaml('kind: Secret\ntype: Opaque\n')).toBeNull()
    expect(decodeDataYaml('kind: Secret\ndata: {}\n')!.keys).toEqual([])
    expect(decodeDataYaml(': [')).toBeNull()
  })

  it('base64 and UTF-8 edge cases', () => {
    expect(base64Bytes('aGk=')).toEqual(new Uint8Array([104, 105]))
    expect(base64Bytes('a')).toBeNull()
    expect(decodeValue('k', b64('tab\there')).binary).toBe(false)
    const utf = btoa(String.fromCharCode(...new TextEncoder().encode('héllo ✓')))
    expect(decodeValue('k', utf).value).toBe('héllo ✓')
  })
})
