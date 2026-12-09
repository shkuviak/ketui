import { isMap, isScalar, parseDocument, Scalar } from 'yaml'

// Decoded view of a Secret's `data` (user-specs US-7.10). Everything happens in the browser, on
// the YAML the Backend already sent; nothing is written back.

export interface DecodedKey {
  key: string
  /** The decoded text; for binary data, empty. */
  value: string
  binary: boolean
  /** Size of the decoded value in bytes. */
  bytes: number
  /** The value is not valid base64 (shown as it is). */
  invalid: boolean
  /** The value as stored (base64). */
  raw: string
}

export interface DecodedData {
  yaml: string
  keys: DecodedKey[]
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** Decodes standard base64 into bytes; null when it isn't valid base64. */
export function base64Bytes(s: string): Uint8Array | null {
  const clean = s.replace(/\s+/g, '')
  if (clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null
  try {
    const bin = atob(clean)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

/** Text when the bytes are UTF-8 without control characters other than tab / newline; else null. */
function asText(bytes: Uint8Array): string | null {
  try {
    const s = utf8.decode(bytes)
    // eslint-disable-next-line no-control-regex
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s) ? null : s
  } catch {
    return null
  }
}

export function decodeValue(key: string, raw: string): DecodedKey {
  const bytes = base64Bytes(raw)
  if (!bytes) return { key, value: raw, binary: false, bytes: raw.length, invalid: true, raw }
  const text = asText(bytes)
  return text === null ? { key, value: '', binary: true, bytes: bytes.length, invalid: false, raw } : { key, value: text, binary: false, bytes: bytes.length, invalid: false, raw }
}

/**
 * Rewrites a Secret's YAML with `data` decoded: text values as plain (or block) strings, binary
 * ones replaced by a `<binary, N bytes>` placeholder. Returns null when the YAML has no `data`
 * map (nothing to decode).
 */
export function decodeDataYaml(yaml: string): DecodedData | null {
  const doc = parseDocument(yaml)
  if (doc.errors.length || !isMap(doc.contents)) return null
  const pair = doc.contents.items.find((p) => isScalar(p.key) && p.key.value === 'data')
  if (!pair || !isMap(pair.value)) return null
  const keys: DecodedKey[] = []
  for (const item of pair.value.items) {
    const key = isScalar(item.key) ? String(item.key.value) : String(item.key)
    const raw = isScalar(item.value) ? String(item.value.value ?? '') : ''
    const d = decodeValue(key, raw)
    keys.push(d)
    if (d.invalid) {
      if (isScalar(item.value)) item.value.comment = ' not valid base64: shown as stored'
      continue
    }
    const node = new Scalar(d.binary ? `<binary, ${d.bytes} bytes>` : d.value)
    if (d.binary) node.comment = ' not text: copy it from the encoded view'
    else if (d.value.includes('\n')) node.type = Scalar.BLOCK_LITERAL
    ;(item as { value: unknown }).value = node
  }
  if (isScalar(pair.key)) pair.key.commentBefore = ' decoded by KETUI (read-only view): x shows base64 again'
  return { yaml: doc.toString({ lineWidth: 0 }), keys }
}
