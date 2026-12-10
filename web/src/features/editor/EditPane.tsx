import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { recordEdit } from '@/features/journal/record'
import Editor, { DiffEditor } from '@monaco-editor/react'
import { parseDocument } from 'yaml'
import { AlertTriangle, BookOpen, Check, CircleX, GitCompare, Loader2, RotateCw, Save, ShieldAlert, X } from 'lucide-react'
import { toast } from 'sonner'
import { editorOptions, monaco, setModelSchema, clearModelSchema } from './monaco'
import { ErrorState, ResourceTitle, Spinner, Toolbar } from './common'
import { useMonacoTheme } from './hooks'
import { editorScrollBindings, useEditorFocusMode } from './focusMode'
import { EditorFocusHint } from './EditorFocusHint'
import { FieldDocs, useCursorPath } from './FieldDocs'
import { mergeEdits } from './merge'
import { confirmDiscard, setDockPaneDirty } from './dirty'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { refFromSel } from '@/features/actions/navigate'
import { askConfirmName, ensureWritable, useProtection } from '@/features/actions/protection'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { tabActions } from '@/store/tabs'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

interface Conflict {
  currentYaml: string
  currentRv: string
}

/** Edit YAML and apply (`e`, US-7.1). */
export default function EditPane({ tab, pane, focused, onClose }: DockPaneProps) {
  const theme = useMonacoTheme()
  const { target } = pane
  const protection = useProtection(target.context)

  const [loadState, setLoadState] = useState<{ loading: boolean; error: string }>({ loading: true, error: '' })
  const [original, setOriginal] = useState('') // the cluster YAML the edit is based on
  const [baseRv, setBaseRv] = useState('')
  const [schema, setSchema] = useState('')
  const [text, setText] = useState('')
  const [view, setView] = useState<'edit' | 'diff'>('edit')
  const [diffSeed, setDiffSeed] = useState('')
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [applying, setApplying] = useState(false)
  const [markerCount, setMarkerCount] = useState(0)
  const [armed, setArmed] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [diffKey, setDiffKey] = useState(0)
  // Field docs (US-7.12), following the cursor of the editor in use (edit, or diff's right side).
  const docsOpen = !!pane.opts.docs
  const toggleDocs = () => tabActions.updateDock(tab.id, pane.id, { docs: docsOpen ? undefined : true })
  const [editor, setEditor] = useState<monaco.editor.ICodeEditor | null>(null)

  const editPath = `ketui://edit/${pane.id}.yaml`
  const diffPath = `ketui://edit/${pane.id}.diff.yaml`
  const editUri = useMemo(() => monaco.Uri.parse(editPath).toString(), [editPath])
  const diffUri = useMemo(() => monaco.Uri.parse(diffPath).toString(), [diffPath])

  // ---- load ----
  useEffect(() => {
    let alive = true
    setLoadState({ loading: true, error: '' })
    api()
      .resources.getObject({ ref: refFromSel(target) })
      .then(
        (res) => {
          if (!alive) return
          setOriginal(res.yaml)
          setText(res.yaml)
          setBaseRv(res.resourceVersion)
          setSchema(res.jsonSchema)
          setConflict(null)
          setView('edit')
          setLoadState({ loading: false, error: '' })
        },
        (e: unknown) => alive && setLoadState({ loading: false, error: errorMessage(e) }),
      )
    return () => {
      alive = false
    }
  }, [target, nonce])

  // ---- schema association ----
  useEffect(() => {
    setModelSchema(editUri, schema)
    setModelSchema(diffUri, schema)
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

  const syntaxErrors = useMemo(() => {
    try {
      return parseDocument(text).errors.length
    } catch {
      return 1
    }
  }, [text])
  const schemaIssues = Math.max(0, markerCount - syntaxErrors)
  const dirty = !loadState.loading && text !== original

  useEffect(() => {
    setDockPaneDirty(pane.id, dirty)
  }, [dirty, pane.id])
  useEffect(() => () => setDockPaneDirty(pane.id, false), [pane.id])
  useEffect(() => {
    if (!dirty) return
    const h = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [dirty])
  useEffect(() => setArmed(false), [text])

  // ---- apply ----
  const apply = useCallback(async () => {
    if (applying || loadState.loading || conflict) return
    if (syntaxErrors > 0) {
      toast.error('Fix YAML syntax errors before applying')
      return
    }
    if (schemaIssues > 0 && !armed) {
      setArmed(true)
      toast.warning(`${schemaIssues} schema issue${schemaIssues > 1 ? 's' : ''}`, { description: 'Press Ctrl+S again to apply anyway.' })
      return
    }
    if (!ensureWritable(target.context)) return
    const confirmName = await askConfirmName(tab.id, target, 'apply')
    if (confirmName === null) return
    setApplying(true)
    try {
      const res = await api().resources.apply({ ref: refFromSel(target), yaml: text, resourceVersion: baseRv, confirmName })
      if (res.conflict) {
        setConflict({ currentYaml: res.currentYaml, currentRv: res.currentResourceVersion })
        toast.warning('Conflict: the resource changed in the cluster', { description: 'Review the changes, then re-open on the latest version or discard.' })
        return
      }
      setBaseRv(res.resourceVersion)
      recordEdit(target, original, text)
      setOriginal(text)
      setView('edit')
      toast.success(`Applied ${target.kind.kind.toLowerCase()}/${target.name}`, { description: res.resourceVersion ? `resourceVersion ${res.resourceVersion}` : undefined })
    } catch (e) {
      toast.error(`Apply failed`, { description: errorMessage(e) })
      recordEdit(target, original, text, errorMessage(e))
    } finally {
      setApplying(false)
    }
  }, [applying, loadState.loading, conflict, syntaxErrors, schemaIssues, armed, tab.id, target, text, baseRv, original])

  const applyRef = useRef(apply)
  applyRef.current = apply

  const reopenOnLatest = () => {
    if (!conflict) return
    try {
      const r = mergeEdits(original, text, conflict.currentYaml)
      setOriginal(conflict.currentYaml)
      setBaseRv(conflict.currentRv)
      setText(r.text)
      setDiffSeed(r.text)
      setDiffKey((k) => k + 1)
      setView('diff')
      setConflict(null)
      if (r.overlaps.length) {
        toast.warning('Some of your edits override cluster changes', { description: r.overlaps.join(', ') })
      } else {
        toast.success('Re-opened on the latest version', { description: 'Your edits are kept and shown as a diff.' })
      }
    } catch (e) {
      toast.error('Could not merge your edits', { description: errorMessage(e) })
    }
  }

  const discard = () => {
    if (!conflict) {
      setText(original)
      return
    }
    setOriginal(conflict.currentYaml)
    setText(conflict.currentYaml)
    setBaseRv(conflict.currentRv)
    setConflict(null)
    setView('edit')
  }

  const toggleDiff = () => {
    if (view === 'edit') {
      setDiffSeed(text)
      setDiffKey((k) => k + 1)
      setView('diff')
    } else setView('edit')
  }

  const reload = () => {
    if (!dirty || window.confirm('Discard edits and reload?')) setNonce((n) => n + 1)
  }

  const close = () => {
    if (confirmDiscard(pane.id)) onClose()
  }

  // Esc leaves the editor but stays on this pane; a second Esc goes back to the Primary Pane.
  const focusMode = useEditorFocusMode(() => tabActions.focus(tab.id, 'dock'))

  // ---- keys ----
  const scope = dockScope(pane)
  useScope(scope, LEVEL.panel, focused)
  useKeys(scope, [
    { keys: ['enter', 'i'], description: 'Focus the editor (Esc leaves it)', group: 'Edit', handler: () => focusMode.enter() },
    ...editorScrollBindings(focusMode.editorRef, 'Edit'),
    { keys: ['ctrl+s', 'meta+s'], description: 'Apply', group: 'Edit', inInput: true, handler: () => void applyRef.current() },
    { keys: ['D'], description: 'Toggle diff view', group: 'Edit', handler: toggleDiff },
    { keys: ['R'], description: 'Reload from cluster (discards edits)', group: 'Edit', handler: reload },
    { keys: ['K'], description: 'Field docs for the field under the cursor (kubectl explain)', group: 'Edit', handler: toggleDocs },
  ])
  const cursorPath = useCursorPath(conflict ? null : editor, docsOpen)

  const onMountCommon = (ed: monaco.editor.IStandaloneCodeEditor) => {
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void applyRef.current())
    focusMode.attach(ed)
    setEditor(ed)
  }

  if (loadState.error) return <ErrorState message={loadState.error} onRetry={() => setNonce((n) => n + 1)} />
  if (loadState.loading) return <Spinner />

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar>
        <ResourceTitle
          target={target}
          extra={
            <>
              <span className="mono ml-1 text-2xs text-fg-subtle">rv {baseRv}</span>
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
            <Button size="icon" variant="ghost" aria-label="Reload" onClick={reload}>
              <RotateCw />
            </Button>
          </Tip>
          <Button size="sm" variant="accent" onClick={() => void apply()} disabled={applying || !!conflict || protection.readOnly || syntaxErrors > 0}>
            {applying ? <Loader2 className="animate-spin" /> : <Save />} Apply
            <span className="text-accent-fg/70">⌃S</span>
          </Button>
          <Tip content="Close">
            <Button size="icon" variant="ghost" aria-label="Close editor" onClick={close}>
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
              Left: current cluster version (rv {conflict.currentRv}). Right: your edits. Re-open on the latest version to keep your edits on top of it, or discard them.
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
              original={conflict.currentYaml}
              modified={text}
              language="yaml"
              theme={theme}
              loading={<Spinner />}
              options={{ ...editorOptions, readOnly: true, renderSideBySide: true, originalEditable: false }}
            />
          ) : view === 'diff' ? (
            <DiffEditor
              key={`diff-${diffKey}`}
              original={original}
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
                m.onDidChangeModelContent(() => setText(m.getValue()))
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
              onChange={(v) => setText(v ?? '')}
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
