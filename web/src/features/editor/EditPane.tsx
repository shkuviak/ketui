import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import Editor, { DiffEditor } from '@monaco-editor/react'
import { AlertTriangle, BookOpen, Check, CircleX, GitCompare, Loader2, RotateCw, Save, ShieldAlert, X } from 'lucide-react'
import { editorOptions, monaco, setModelSchema, clearModelSchema } from './monaco'
import { ErrorState, ResourceTitle, Spinner, Toolbar } from './common'
import { useKindSchema, useMonacoTheme } from './hooks'
import { editorScrollBindings, useEditorFocusMode } from './focusMode'
import { EditorFocusHint } from './EditorFocusHint'
import { FieldDocs, useCursorPath } from './FieldDocs'
import { createEditSession, isDirty, syntaxErrorCount } from './editSession'
import { useProtection } from '@/features/actions/protection'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { tabActions } from '@/store/tabs'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/** Edit YAML and apply (`e`, US-7.1). */
export default function EditPane({ tab, pane, focused, onClose }: DockPaneProps<'edit'>) {
  const theme = useMonacoTheme()
  const { target } = pane
  const protection = useProtection(target.context)

  const session = useMemo(() => createEditSession(tab.id, pane.id, target), [tab.id, pane.id, target])
  useEffect(() => session.open(), [session])
  const edit = useStore(session.store)
  const { base, text, conflict, applying } = edit
  const schema = useKindSchema(target.context, target.kind, true) // validation starts once it is here
  const [view, setView] = useState<'edit' | 'diff'>('edit')
  const [diffSeed, setDiffSeed] = useState('')
  const [markerCount, setMarkerCount] = useState(0)
  const [diffKey, setDiffKey] = useState(0)
  // Field docs (US-7.12), following the cursor of the editor in use (edit, or diff's right side).
  const docsOpen = !!pane.opts.docs
  const toggleDocs = () => tabActions.updateDock(tab.id, pane.id, { docs: docsOpen ? undefined : true })
  const [editor, setEditor] = useState<monaco.editor.ICodeEditor | null>(null)

  const editPath = `ketui://edit/${pane.id}.yaml`
  const diffPath = `ketui://edit/${pane.id}.diff.yaml`
  const editUri = useMemo(() => monaco.Uri.parse(editPath).toString(), [editPath])
  const diffUri = useMemo(() => monaco.Uri.parse(diffPath).toString(), [diffPath])

  // A new version starts in the editor, not in the diff.
  const loading = edit.status === 'loading'
  useEffect(() => {
    if (loading) setView('edit')
  }, [loading])

  // ---- schema association ----
  useEffect(() => {
    setModelSchema(editUri, schema ?? '')
    setModelSchema(diffUri, schema ?? '')
    return () => {
      clearModelSchema(editUri)
      clearModelSchema(diffUri)
    }
  }, [schema, editUri, diffUri])

  // ---- markers (schema + syntax issues from monaco-yaml) ----
  useEffect(() => {
    const uri = view === 'diff' ? diffUri : editUri
    const count = () => {
      const ms = monaco.editor.getModelMarkers({}).filter((m) => m.resource.toString() === uri)
      setMarkerCount(ms.filter((m) => m.severity >= monaco.MarkerSeverity.Warning).length)
    }
    count()
    const d = monaco.editor.onDidChangeMarkers((uris) => {
      if (uris.some((u) => u.toString() === uri)) count()
    })
    return () => d.dispose()
  }, [view, editUri, diffUri])

  const syntaxErrors = useMemo(() => syntaxErrorCount(text), [text])
  const schemaIssues = Math.max(0, markerCount - syntaxErrors)
  const dirty = isDirty(edit)

  const apply = async () => {
    if (await session.apply(schemaIssues)) setView('edit')
  }
  const applyRef = useRef(apply)
  applyRef.current = apply

  const showDiff = (modified: string) => {
    setDiffSeed(modified)
    setDiffKey((k) => k + 1)
    setView('diff')
  }
  const reopenOnLatest = () => {
    const merged = session.reopenOnLatest()
    if (merged !== null) showDiff(merged)
  }
  const discard = () => {
    session.discard()
    setView('edit')
  }

  const toggleDiff = () => {
    if (view === 'edit') showDiff(text)
    else setView('edit')
  }

  // Esc leaves the editor but stays on this pane; a second Esc goes back to the Primary Pane.
  const focusMode = useEditorFocusMode(() => tabActions.focus(tab.id, 'dock'))

  // ---- keys ----
  const scope = dockScope(pane)
  useScope(scope, LEVEL.panel, focused)
  useKeys(scope, [
    { keys: ['enter', 'i'], description: 'Focus the editor (Esc leaves it)', group: 'Edit', handler: () => focusMode.enter() },
    ...editorScrollBindings(focusMode.editorRef, 'Edit'),
    { keys: ['ctrl+s', 'meta+s'], description: 'Apply', group: 'Edit', inEditor: true, handler: () => void applyRef.current() },
    { keys: ['D'], description: 'Toggle diff view', group: 'Edit', handler: toggleDiff },
    { keys: ['R'], description: 'Reload from cluster (discards edits)', group: 'Edit', handler: session.reload },
    { keys: ['K'], description: 'Field docs for the field under the cursor (kubectl explain)', group: 'Edit', handler: toggleDocs },
  ])
  const cursorPath = useCursorPath(conflict ? null : editor, docsOpen)

  const onMountCommon = (ed: monaco.editor.IStandaloneCodeEditor) => {
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void applyRef.current())
    focusMode.attach(ed)
    setEditor(ed)
  }

  if (edit.status === 'error') return <ErrorState message={edit.error} onRetry={session.reload} />
  if (loading) return <Spinner />

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar>
        <ResourceTitle
          target={target}
          extra={
            <>
              <span className="mono ml-1 text-2xs text-fg-subtle">rv {base.rv}</span>
              {dirty && (
                <span className="ml-1 inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 text-2xs font-medium text-accent">
                  <span className="size-1.5 rounded-full bg-accent" /> modified
                </span>
              )}
            </>
          }
        />
        <div className="ml-auto flex items-center gap-1.5">
          {!conflict && <EditorFocusHint inEditor={focusMode.inEditor} onEnter={focusMode.enter} label="edit" />}
          {syntaxErrors > 0 ? (
            <span className="inline-flex items-center gap-1 text-xs text-error">
              <CircleX className="size-3.5" /> {syntaxErrors} syntax error{syntaxErrors > 1 ? 's' : ''}
            </span>
          ) : schemaIssues > 0 ? (
            <span className="inline-flex items-center gap-1 text-xs text-warning">
              <AlertTriangle className="size-3.5" /> {schemaIssues} schema issue{schemaIssues > 1 ? 's' : ''}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-xs text-fg-subtle">
              <Check className="size-3.5 text-ok" /> valid
            </span>
          )}
          {protection.protected && (
            <Tip content={protection.readOnly ? 'Read-only Context' : 'Protected Context: you will type the name to confirm'}>
              <span className="inline-flex items-center gap-1 rounded bg-protected-soft px-1.5 text-2xs font-medium text-protected">
                <ShieldAlert className="size-3" /> {protection.readOnly ? 'read-only' : 'protected'}
              </span>
            </Tip>
          )}
          <div className="mx-1 h-4 w-px bg-border" />
          <Tip content="Field docs: kubectl explain for the field under the cursor (Shift K)">
            <Button size="sm" variant={docsOpen ? 'subtle' : 'ghost'} onClick={toggleDocs} aria-pressed={docsOpen} data-testid="docs-toggle">
              <BookOpen /> Docs
            </Button>
          </Tip>
          <Tip content="Diff against the base version (Shift D)">
            <Button size="sm" variant={view === 'diff' ? 'subtle' : 'ghost'} onClick={toggleDiff} disabled={!!conflict}>
              <GitCompare /> Diff
            </Button>
          </Tip>
          <Tip content="Reload from cluster (Shift R)">
            <Button size="icon" variant="ghost" aria-label="Reload" onClick={session.reload}>
              <RotateCw />
            </Button>
          </Tip>
          <Button size="sm" variant="accent" onClick={() => void apply()} disabled={applying || !!conflict || protection.readOnly || syntaxErrors > 0}>
            {applying ? <Loader2 className="animate-spin" /> : <Save />} Apply
            <span className="text-accent-fg/70">⌃S</span>
          </Button>
          <Tip content="Close">
            <Button size="icon" variant="ghost" aria-label="Close editor" onClick={onClose}>
              <X />
            </Button>
          </Tip>
        </div>
      </Toolbar>

      {conflict && (
        <div className="flex shrink-0 items-start gap-3 border-b border-warning/30 bg-warning/10 px-3 py-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1 text-sm">
            <div className="font-medium">This resource changed in the cluster since you opened it.</div>
            <div className="text-xs text-fg-muted">
              Left: current cluster version (rv {conflict.rv}). Right: your edits. Re-open on the latest version to keep your edits on top of it, or discard them.
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" variant="accent" onClick={reopenOnLatest}>
              Re-open on latest, keep my edits
            </Button>
            <Button size="sm" variant="ghost" onClick={discard}>
              Discard my edits
            </Button>
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className={cn('relative min-h-0 min-w-0 flex-1')}>
          {conflict ? (
            <DiffEditor
              key="conflict"
              original={conflict.yaml}
              modified={text}
              language="yaml"
              theme={theme}
              loading={<Spinner />}
              options={{ ...editorOptions, readOnly: true, renderSideBySide: true, originalEditable: false }}
            />
          ) : view === 'diff' ? (
            <DiffEditor
              key={`diff-${diffKey}`}
              original={base.yaml}
              modified={diffSeed}
              modifiedModelPath={diffPath}
              originalModelPath={`ketui://edit/${pane.id}.base.yaml`}
              language="yaml"
              theme={theme}
              loading={<Spinner />}
              options={{ ...editorOptions, renderSideBySide: true, originalEditable: false }}
              onMount={(ed) => {
                const m = ed.getModifiedEditor() as monaco.editor.IStandaloneCodeEditor
                onMountCommon(m)
                m.onDidChangeModelContent(() => session.change(m.getValue()))
              }}
            />
          ) : (
            <Editor
              value={text}
              language="yaml"
              theme={theme}
              path={editPath}
              loading={<Spinner />}
              options={{ ...editorOptions }}
              onChange={(v) => session.change(v ?? '')}
              onMount={(ed) => {
                onMountCommon(ed)
                if (focused) ed.focus()
              }}
            />
          )}
        </div>
        {docsOpen && !conflict && <FieldDocs schema={schema} kind={target.kind.kind} cursorPath={cursorPath} onClose={toggleDocs} />}
      </div>
    </div>
  )
}
