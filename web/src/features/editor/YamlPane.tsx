import { useEffect, useMemo, useState } from 'react'
import Editor from '@monaco-editor/react'
import { BookOpen, Copy, Eye, EyeOff, KeyRound, Pencil, RotateCw } from 'lucide-react'
import { toast } from 'sonner'
import { editorOptions, type monaco } from './monaco'
import { FieldDocs, useCursorPath } from './FieldDocs'
import { ErrorState, ResourceTitle, Spinner, Toolbar } from './common'
import { useAsync, useKindSchema, useMonacoTheme } from './hooks'
import { editorScrollBindings, useEditorFocusMode } from './focusMode'
import { EditorFocusHint } from './EditorFocusHint'
import { useFlash, useLiveObject, useReloadOnChange } from './live'
import { LiveBadge } from './common'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { refFromSel } from '@/features/actions/navigate'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { tabActions } from '@/store/tabs'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { cn, copyText } from '@/lib/utils'
import { isSecret } from '@/lib/k8s'
import { decodeDataYaml, type DecodedKey } from './dataDecode'

/** Read-only YAML of one resource (`y`). */
export default function YamlPane({ tab, pane, focused, focusKey = 'dock' }: DockPaneProps<'yaml'>) {
  const theme = useMonacoTheme()
  const { target } = pane
  const obj = useAsync(() => api().resources.getObject({ ref: refFromSel(target) }), [target.context, target.uid, target.name, target.namespace])
  const focusMode = useEditorFocusMode(() => tabActions.focus(tab.id, focusKey))
  // Live: refetch when the resource changes in the cluster (US-7.7).
  const live = useLiveObject(target)
  useReloadOnChange(live.rv, obj.data?.resourceVersion, obj.reload, !live.gone)
  const flash = useFlash(obj.data?.resourceVersion)
  const raw = obj.data?.yaml
  // Secrets: `x` shows `data` decoded (US-7.10), in the browser only.
  const secret = isSecret(target.kind)
  // Kept in the pane's options (the flag only, never the values), so `x` on a Secret row finds it.
  const decoded = secret && !!pane.opts.decode
  const decodedData = useMemo(() => (secret && raw !== undefined ? decodeDataYaml(raw) : null), [secret, raw])
  const showDecoded = decoded && !!decodedData
  const yaml = showDecoded ? decodedData.yaml : raw
  // Update the model in place so scroll position, folding and an open find widget survive a refresh.
  useEffect(() => {
    const ed = focusMode.editorRef.current
    const model = ed?.getModel()
    if (!ed || !model || yaml === undefined || model.getValue() === yaml) return
    const view = ed.saveViewState()
    model.setValue(yaml)
    if (view) ed.restoreViewState(view)
  }, [yaml, focusMode.editorRef])

  const scope = dockScope(pane)
  useScope(scope, LEVEL.panel, focused)
  const copy = async () => {
    if (yaml !== undefined && (await copyText(yaml))) toast.success(showDecoded ? 'Decoded YAML copied' : 'YAML copied', showDecoded ? { description: 'Not applyable as is: data holds plain text.' } : undefined)
  }
  const toggleDecode = () => {
    if (!secret) return false
    if (!decodedData) {
      toast('Nothing to decode', { description: 'This Secret has no data.' })
      return
    }
    tabActions.updateDock(tab.id, pane.id, { decode: decoded ? undefined : true })
  }
  const edit = () => tabActions.openDock(tab.id, { type: 'edit', target, opts: {} })
  // Field docs (US-7.12): kept in the pane's options, like `decode`.
  const docsOpen = !!pane.opts.docs
  const schema = useKindSchema(target.context, target.kind, docsOpen)
  const toggleDocs = () => tabActions.updateDock(tab.id, pane.id, { docs: docsOpen ? undefined : true })
  const [editor, setEditor] = useState<monaco.editor.ICodeEditor | null>(null)
  const cursorPath = useCursorPath(editor, docsOpen)
  useKeys(scope, [
    { keys: ['enter', 'i'], description: 'Focus the editor (Esc leaves it)', group: 'YAML', handler: () => focusMode.enter() },
    ...editorScrollBindings(focusMode.editorRef, 'YAML'),
    { keys: ['R'], description: 'Refresh YAML', group: 'YAML', handler: () => obj.reload() },
    { keys: ['e'], description: 'Edit this resource', group: 'YAML', handler: edit },
    { keys: ['K'], description: 'Field docs for the field under the cursor (kubectl explain)', group: 'YAML', handler: toggleDocs },
    secret && { keys: ['x'], description: showDecoded ? 'Show data as stored (base64)' : 'Decode the Secret’s data', group: 'YAML', handler: toggleDecode },
    { keys: ['ctrl+shift+c', 'Y'], description: 'Copy YAML', group: 'YAML', handler: () => void copy() },
    {
      keys: ['/'],
      description: 'Find in YAML',
      group: 'YAML',
      handler: () => {
        const ed = focusMode.editorRef.current
        if (!ed) return false
        ed.focus()
        void ed.getAction('actions.find')?.run()
      },
    },
  ])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar>
        <ResourceTitle
          target={target}
          extra={obj.data && <LiveBadge rv={obj.data.resourceVersion} flash={flash} gone={live.gone} />}
        />
        <div className="ml-auto flex items-center gap-1">
          {obj.data && <EditorFocusHint inEditor={focusMode.inEditor} onEnter={focusMode.enter} />}
          {secret && obj.data && (
            <Tip content={showDecoded ? 'Show data as stored, base64 (x)' : 'Decode data (x)'}>
              <Button size="sm" variant={showDecoded ? 'accent' : 'ghost'} onClick={toggleDecode} aria-pressed={showDecoded} data-testid="decode-toggle">
                {showDecoded ? <EyeOff /> : <Eye />} {showDecoded ? 'Decoded' : 'Decode'} <span className={cn(!showDecoded && 'text-fg-subtle')}>x</span>
              </Button>
            </Tip>
          )}
          <Tip content="Field docs: kubectl explain for the field under the cursor (Shift K)">
            <Button size="sm" variant={docsOpen ? 'subtle' : 'ghost'} onClick={toggleDocs} aria-pressed={docsOpen} data-testid="docs-toggle">
              <BookOpen /> Docs
            </Button>
          </Tip>
          <Tip content="Refresh (R)">
            <Button size="icon" variant="ghost" onClick={() => obj.reload()} aria-label="Refresh">
              <RotateCw />
            </Button>
          </Tip>
          <Tip content="Copy YAML (Shift Y)">
            <Button size="icon" variant="ghost" onClick={() => void copy()} aria-label="Copy YAML">
              <Copy />
            </Button>
          </Tip>
          <Button size="sm" variant="ghost" onClick={edit}>
            <Pencil /> Edit <span className="text-fg-subtle">e</span>
          </Button>
        </div>
      </Toolbar>
      {showDecoded && <DataKeys keys={decodedData.keys} />}
      <div className="flex min-h-0 flex-1">
        <div className="relative min-h-0 min-w-0 flex-1">
          {obj.error && !obj.data ? (
            <ErrorState message={errorMessage(obj.error)} onRetry={obj.reload} />
          ) : !obj.data ? (
            <Spinner />
          ) : (
            <Editor
              defaultValue={yaml}
              language="yaml"
              theme={theme}
              path={`ketui://view/${target.context}/${target.namespace || '_'}/${target.kind.kind}/${target.name}.yaml`}
              loading={<Spinner />}
              options={{ ...editorOptions, readOnly: true, domReadOnly: true, renderLineHighlight: 'none' }}
              onMount={(ed) => {
                // A read-only view must never take the keyboard away from the global
                // key system when it mounts; Enter / i / `/` or a click focus it.
                const active = document.activeElement
                if (active instanceof HTMLElement && ed.getContainerDomNode().contains(active)) active.blur()
                focusMode.attach(ed)
                setEditor(ed)
                // A model reused from an earlier mount (same path) may hold an older revision.
                const model = ed.getModel()
                if (model && yaml !== undefined && model.getValue() !== yaml) model.setValue(yaml)
              }}
            />
          )}
        </div>
        {docsOpen && obj.data && <FieldDocs schema={schema} kind={target.kind.kind} cursorPath={cursorPath} onClose={toggleDocs} />}
      </div>
    </div>
  )
}

/** Decoded Secret keys: a click copies a value (binary ones as base64). */
function DataKeys({ keys }: { keys: DecodedKey[] }) {
  const copy = async (k: DecodedKey) => {
    const text = k.binary || k.invalid ? k.raw : k.value
    if (await copyText(text)) toast.success(`Copied ${k.key}`, { description: k.binary ? `Binary (${k.bytes} bytes): copied as base64.` : k.invalid ? 'Not valid base64: copied as stored.' : undefined })
    else toast.error('Clipboard unavailable')
  }
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-bg-subtle px-2 py-1 text-xs" data-testid="secret-keys">
      <KeyRound className="size-3.5 text-fg-subtle" />
      <span className="mr-1 text-fg-subtle">Copy</span>
      {keys.map((k) => (
        <button
          key={k.key}
          type="button"
          onClick={() => void copy(k)}
          title={k.binary ? `${k.bytes} bytes of binary data: copied as base64` : `${k.bytes} bytes`}
          className="mono inline-flex h-5 items-center gap-1 rounded border border-border bg-bg px-1.5 text-fg-muted hover:border-accent/50 hover:text-fg"
        >
          {k.key}
          {k.binary && <span className="text-fg-subtle">bin</span>}
        </button>
      ))}
    </div>
  )
}
