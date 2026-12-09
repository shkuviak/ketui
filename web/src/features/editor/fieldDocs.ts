import { isMap, isScalar, isSeq, parseDocument, type Node as YamlNode } from 'yaml'

/**
 * Field docs (`kubectl explain`, US-7.12): the YAML path under the cursor, resolved in the kind's
 * JSON Schema (the OpenAPI v3 schema the Backend sends with the object, technical-specs §7).
 * Pure functions; the panel lives in FieldDocs.tsx.
 */

/** A path in a manifest: map keys, and list indexes (any number stands for "an item"). */
export type FieldPath = (string | number)[]

type Schema = Record<string, unknown>

export interface FieldInfo {
  name: string
  /** kubectl explain's type label: `string`, `[]Object`, `map[string]string`, `IntOrString`… */
  type: string
  required: boolean
  description: string
}

export interface FieldDoc extends FieldInfo {
  /** The path that was resolved (may be shorter than asked when a field is unknown). */
  path: FieldPath
  /** Asked path went into a field the schema doesn't know. */
  unknown?: string
  enum?: string[]
  default?: string
  format?: string
  /** Sub-fields (objects), sorted by name. */
  fields: FieldInfo[]
}

// ---------- YAML path under the cursor ----------

type Range = [number, number, number] | null | undefined

const inRange = (r: Range, offset: number) => !!r && offset >= r[0] && offset <= r[2]

/**
 * The path of the node under `offset` in a YAML text. A cursor in a line's indentation (or past its
 * end) counts as on the line's first character, so the whole line points at its key.
 */
export function yamlPathAt(text: string, offset: number): FieldPath {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  let lineEnd = text.indexOf('\n', offset)
  if (lineEnd < 0) lineEnd = text.length
  const line = text.slice(lineStart, lineEnd)
  const first = lineStart + (line.length - line.trimStart().length)
  if (offset < first || offset >= lineEnd) offset = first
  // A list dash belongs to the item after it.
  while (text[offset] === '-' && text[offset + 1] === ' ') offset += 2

  let doc
  try {
    doc = parseDocument(text, { keepSourceTokens: false, strict: false })
  } catch {
    return []
  }
  const path: FieldPath = []
  let node = doc.contents as YamlNode | null
  for (let guard = 0; node && guard < 100; guard++) {
    if (isMap(node)) {
      const pair = node.items.find((p) => {
        const k = p.key as YamlNode | null
        const v = p.value as YamlNode | null
        const start = k?.range?.[0] ?? v?.range?.[0]
        const end = v?.range?.[2] ?? k?.range?.[2]
        return start !== undefined && end !== undefined && offset >= start && offset <= end
      })
      if (!pair) break
      const k = pair.key as YamlNode | null
      path.push(isScalar(k) ? String(k.value) : String(k))
      if (inRange(k?.range, offset)) break
      node = pair.value as YamlNode | null
      continue
    }
    if (isSeq(node)) {
      const i = node.items.findIndex((it) => inRange((it as YamlNode | null)?.range, offset))
      if (i < 0) break
      path.push(i)
      node = node.items[i] as YamlNode | null
      continue
    }
    break
  }
  return path
}

// ---------- schema ----------

const REF_PREFIXES = ['#/definitions/', '#/components/schemas/']

/** Follows `$ref` and merges `allOf` (k8s wraps refs as `allOf: [{$ref}]` + description/default). */
function deref(root: Schema, s: unknown, depth = 0): Schema {
  if (!s || typeof s !== 'object' || depth > 32) return {}
  let out = s as Schema
  const ref = out.$ref
  if (typeof ref === 'string') {
    const prefix = REF_PREFIXES.find((p) => ref.startsWith(p))
    const defs = (root.definitions ?? (root.components as Schema | undefined)?.schemas) as Record<string, unknown> | undefined
    const target = prefix && defs ? defs[ref.slice(prefix.length)] : undefined
    const rest = { ...out }
    delete rest.$ref
    out = { ...deref(root, target, depth + 1), ...rest }
  }
  if (Array.isArray(out.allOf)) {
    const { allOf, ...rest } = out
    let merged: Schema = {}
    let props: Schema = {}
    for (const part of allOf) {
      const d = deref(root, part, depth + 1)
      props = { ...props, ...((d.properties as Schema | undefined) ?? {}) }
      merged = { ...merged, ...d }
    }
    if (Object.keys(props).length) merged.properties = props
    out = { ...merged, ...rest }
  }
  return out
}

function child(root: Schema, s: Schema, seg: string | number): Schema | undefined {
  if (typeof seg === 'number') return s.items ? deref(root, s.items) : undefined
  const props = s.properties as Record<string, unknown> | undefined
  if (props && seg in props) return deref(root, props[seg])
  const ap = s.additionalProperties
  if (ap && typeof ap === 'object') return deref(root, ap)
  return undefined
}

/** kubectl explain's type label. */
export function typeLabel(root: Schema, s: Schema, depth = 0): string {
  if (s['x-kubernetes-int-or-string']) return 'IntOrString'
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type
  if (type === 'array') return `[]${depth > 4 ? 'Object' : typeLabel(root, deref(root, s.items), depth + 1)}`
  if (type === 'object' || (!type && (s.properties || s.additionalProperties || s['x-kubernetes-preserve-unknown-fields']))) {
    const ap = s.additionalProperties
    if (!s.properties && ap && typeof ap === 'object') return `map[string]${depth > 4 ? 'Object' : typeLabel(root, deref(root, ap), depth + 1)}`
    return 'Object'
  }
  return typeof type === 'string' ? type : 'Object'
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** Parses a JSON Schema document; null when there is none or it is broken. */
export function parseSchema(json: string | undefined): Schema | null {
  if (!json) return null
  try {
    const s = JSON.parse(json) as unknown
    return s && typeof s === 'object' ? (s as Schema) : null
  } catch {
    return null
  }
}

/** Resolves a path in a kind's schema, like `kubectl explain <kind>.<path>`. */
export function explain(root: Schema, path: FieldPath): FieldDoc {
  let s = deref(root, root)
  let parent: Schema | undefined
  const done: FieldPath = []
  let unknown: string | undefined
  for (const seg of path) {
    const next = child(root, s, seg)
    if (!next) {
      // Only a schema that lists its fields can say a field doesn't exist.
      if (typeof seg === 'string' && s.properties && !s['x-kubernetes-preserve-unknown-fields']) unknown = seg
      break
    }
    parent = s
    s = next
    done.push(seg)
  }
  const last = [...done].reverse().find((x) => typeof x === 'string') as string | undefined
  const lastSeg = done[done.length - 1]
  const required = typeof lastSeg === 'string' && !!parent && Array.isArray(parent.required) && parent.required.includes(lastSeg)
  // A list item or a map entry: its description is usually on the list or map itself.
  let description = str(s.description)
  const entry = typeof lastSeg === 'number' || !((parent?.properties as Schema | undefined) ?? {})[lastSeg as string]
  if (!description && parent && done.length && entry) description = str(parent.description)
  // A list shows its items' fields, as kubectl explain does.
  let item = s
  for (let i = 0; item.type === 'array' && item.items && i < 4; i++) item = deref(root, item.items)
  const props = (item.properties ?? {}) as Record<string, unknown>
  const req = new Set(Array.isArray(item.required) ? (item.required as string[]) : [])
  const fields = Object.keys(props)
    .sort()
    .map((name) => {
      const f = deref(root, props[name])
      return { name, type: typeLabel(root, f), required: req.has(name), description: str(f.description) }
    })
  const def = s.default
  return {
    name: last ?? '',
    path: done,
    unknown,
    type: typeLabel(root, s),
    required,
    description,
    enum: Array.isArray(s.enum) ? s.enum.map(String) : undefined,
    default: def === undefined || (typeof def === 'object' && def !== null && !Object.keys(def).length) ? undefined : JSON.stringify(def),
    format: str(s.format) || undefined,
    fields,
  }
}

/** `spec.template.spec.containers.image`: the path as `kubectl explain` takes it (no list indexes). */
export function explainPath(path: FieldPath): string {
  return path.filter((p) => typeof p === 'string').join('.')
}

/** First sentence-ish of a description, for field lists. */
export function summary(description: string, max = 120): string {
  const firstPara = description.split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim()
  const m = /^(.+?[.!?])(\s|$)/.exec(firstPara)
  const s = m ? m[1] : firstPara
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}
