import { Fragment, useEffect, useMemo, useState } from 'react'
import { BookOpen, ChevronRight, Copy, X } from 'lucide-react'
import { toast } from 'sonner'
import { explain, explainPath, parseSchema, summary, yamlPathAt, type FieldPath } from './schemaDocs'
import type { monaco } from './monaco'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { cn, copyText } from '@/lib/utils'

const samePath = (a: FieldPath, b: FieldPath) => a.length === b.length && a.every((x, i) => x === b[i])

/** The YAML path under an editor's cursor, updated as it moves or the text changes. */
export function useCursorPath(editor: monaco.editor.ICodeEditor | null, enabled: boolean): FieldPath {
  const [path, setPath] = useState<FieldPath>([])
  useEffect(() => {
    if (!editor || !enabled) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const update = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const model = editor.getModel()
        const pos = editor.getPosition()
        if (!model || !pos) return
        const next = yamlPathAt(model.getValue(), model.getOffsetAt(pos))
        setPath((prev) => (samePath(prev, next) ? prev : next))
      }, 60)
    }
    update()
    const subs = [editor.onDidChangeCursorPosition(update), editor.onDidChangeModelContent(update), editor.onDidChangeModel(update)]
    return () => {
      clearTimeout(timer)
      subs.forEach((d) => d.dispose())
    }
  }, [editor, enabled])
  return path
}

/** Description text with its URLs as links. */
function Linkified({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s)]+[^\s).,;])/g)
  return (
    <>
      {parts.map((p, i) =>
        i % 2 ? (
          <a key={i} href={p} target="_blank" rel="noreferrer" className="text-accent hover:underline">
            {p}
          </a>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  )
}

/**
 * Field docs side panel (`K`, US-7.12): `kubectl explain` for the field under the cursor, from the
 * kind's schema. Clicking a sub-field or a breadcrumb browses; moving the cursor follows it again.
 */
export function FieldDocs({ schema, kind, cursorPath, onClose }: { schema: string | undefined; kind: string; cursorPath: FieldPath; onClose: () => void }) {
  const root = useMemo(() => parseSchema(schema), [schema])
  const [browse, setBrowse] = useState<FieldPath | null>(null)
  const cursorKey = JSON.stringify(cursorPath)
  useEffect(() => setBrowse(null), [cursorKey])
  const doc = useMemo(() => (root ? explain(root, browse ?? cursorPath) : null), [root, browse, cursorPath])

  const command = doc ? `kubectl explain ${[kind.toLowerCase(), explainPath(doc.path)].filter(Boolean).join('.')}` : ''
  const copyCommand = async () => {
    if (await copyText(command)) toast.success('Copied', { description: command })
  }

  return (
    <aside className="flex w-[340px] shrink-0 flex-col border-l border-border bg-bg" data-testid="field-docs" aria-label="Field docs">
      <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-border px-2.5 text-xs text-fg-muted">
        <BookOpen className="size-3.5" />
        <span className="font-medium">Field docs</span>
        {browse && <span className="text-2xs text-fg-subtle">· browsing (move the cursor to follow it)</span>}
        <Tip content="Close field docs (Shift K)">
          <Button size="icon" variant="ghost" className="ml-auto size-6" onClick={onClose} aria-label="Close field docs">
            <X />
          </Button>
        </Tip>
      </div>
      {schema === undefined ? (
        <div className="p-3 text-sm text-fg-muted">Loading the schema…</div>
      ) : !doc ? (
        <div className="p-3 text-sm text-fg-muted">No schema for this kind: the cluster publishes no OpenAPI v3 schema for it.</div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto px-3 py-2 text-sm">
          <nav className="mono flex flex-wrap items-center gap-0.5 text-xs text-fg-subtle" aria-label="Field path">
            <button type="button" className="hover:text-fg" onClick={() => setBrowse([])}>
              {kind}
            </button>
            {doc.path.map((seg, i) =>
              typeof seg === 'number' ? (
                <span key={i}>[]</span>
              ) : (
                <Fragment key={i}>
                  <ChevronRight className="size-3" />
                  <button type="button" className={cn('hover:text-fg', i === doc.path.length - 1 && 'text-fg')} onClick={() => setBrowse(doc.path.slice(0, i + 1))}>
                    {seg}
                  </button>
                </Fragment>
              ),
            )}
          </nav>

          <div className="mt-2 flex flex-wrap items-baseline gap-1.5" data-testid="field-docs-title">
            <span className="mono font-medium text-fg">{doc.name || kind}</span>
            <span className="mono text-xs text-fg-subtle">&lt;{doc.type}&gt;</span>
            {doc.required && <span className="rounded bg-accent-soft px-1 text-2xs font-medium text-accent">required</span>}
            {doc.format && <span className="text-2xs text-fg-subtle">{doc.format}</span>}
          </div>

          {doc.unknown && (
            <div className="mt-1.5 rounded bg-warning/10 px-2 py-1 text-xs text-warning">
              <span className="mono">{doc.unknown}</span> is not a field of {doc.name || kind}.
            </div>
          )}

          {doc.description ? (
            <p className="mt-2 text-xs leading-relaxed whitespace-pre-wrap text-fg-muted" data-testid="field-docs-description">
              <Linkified text={doc.description} />
            </p>
          ) : (
            <p className="mt-2 text-xs text-fg-subtle italic">No description.</p>
          )}

          {doc.enum && (
            <div className="mt-2 flex flex-wrap items-center gap-1 text-xs">
              <span className="text-fg-subtle">One of</span>
              {doc.enum.map((v) => (
                <code key={v} className="mono rounded border border-border bg-bg-subtle px-1">
                  {v}
                </code>
              ))}
            </div>
          )}
          {doc.default && (
            <div className="mt-1 text-xs text-fg-subtle">
              Default <code className="mono text-fg-muted">{doc.default}</code>
            </div>
          )}

          {doc.fields.length > 0 && (
            <>
              <div className="mt-3 mb-1 text-2xs font-medium tracking-wide text-fg-subtle uppercase">Fields</div>
              <ul className="-mx-1.5" data-testid="field-docs-fields">
                {doc.fields.map((f) => (
                  <li key={f.name}>
                    <button
                      type="button"
                      className="w-full rounded px-1.5 py-1 text-left hover:bg-bg-subtle"
                      onClick={() => setBrowse([...doc.path, ...(doc.type.startsWith('[]') ? [0] : []), f.name])}
                    >
                      <span className="mono text-xs text-fg">{f.name}</span> <span className="mono text-2xs text-fg-subtle">&lt;{f.type}&gt;</span>
                      {f.required && <span className="ml-1 text-2xs text-accent">required</span>}
                      {f.description && <span className="block text-2xs leading-snug text-fg-muted">{summary(f.description)}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}

          <button type="button" onClick={() => void copyCommand()} className="mono mt-3 inline-flex max-w-full items-center gap-1 truncate text-2xs text-fg-subtle hover:text-fg" title="Copy">
            <Copy className="size-3 shrink-0" />
            <span className="truncate">{command}</span>
          </button>
        </div>
      )}
    </aside>
  )
}
