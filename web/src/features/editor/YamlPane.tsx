import { useEffect } from 'react'
import Editor from '@monaco-editor/react'
import { Copy, Pencil, RotateCw } from 'lucide-react'
import { toast } from 'sonner'
import { editorOptions } from './monaco'
import { ErrorState, ResourceTitle, Spinner, Toolbar } from './common'
import { useAsync, useMonacoTheme } from './hooks'
import { useEditorFocusMode } from './focusMode'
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
import { copyText } from '@/lib/utils'

/** Read-only YAML of one resource (`y`). */
export default function YamlPane({ tab, pane, focused, focusKey = 'dock' }: DockPaneProps) {
  const theme = useMonacoTheme()
  const { target } = pane
  const obj = useAsync(() => api().resources.getObject({ ref: refFromSel(tab.context, target) }), [tab.context, target.uid, target.name, target.namespace])
  const focusMode = useEditorFocusMode(() => tabActions.focus(tab.id, focusKey))
  // Live: refetch when the resource changes in the cluster (US-7.7).
  const live = useLiveObject(tab.context, target)
  useReloadOnChange(live.rv, obj.data?.resourceVersion, obj.reload, !live.gone)
  const flash = useFlash(obj.data?.resourceVersion)
  const yaml = obj.data?.yaml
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
    if (obj.data && (await copyText(obj.data.yaml))) toast.success('YAML copied')
  }
  const edit = () => tabActions.openDock(tab.id, { type: 'edit', target, opts: {} })
  useKeys(scope, [
    { keys: ['enter', 'i'], description: 'Focus the editor (Esc leaves it)', group: 'YAML', handler: () => focusMode.enter() },
    { keys: ['R'], description: 'Refresh YAML', group: 'YAML', handler: () => obj.reload() },
    { keys: ['e'], description: 'Edit this resource', group: 'YAML', handler: edit },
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
      <div className="relative min-h-0 flex-1">
        {obj.error && !obj.data ? (
          <ErrorState message={errorMessage(obj.error)} onRetry={obj.reload} />
        ) : !obj.data ? (
          <Spinner />
        ) : (
          <Editor
            defaultValue={obj.data.yaml}
            language="yaml"
            theme={theme}
            path={`ketui://view/${tab.context}/${target.namespace || '_'}/${target.kind.kind}/${target.name}.yaml`}
            loading={<Spinner />}
            options={{ ...editorOptions, readOnly: true, domReadOnly: true, renderLineHighlight: 'none' }}
            onMount={(ed) => {
              // A read-only view must never take the keyboard away from the global
              // key system when it mounts; Enter / i / `/` or a click focus it.
              const active = document.activeElement
              if (active instanceof HTMLElement && ed.getContainerDomNode().contains(active)) active.blur()
              focusMode.attach(ed)
              // A model reused from an earlier mount (same path) may hold an older revision.
              const model = ed.getModel()
              if (model && obj.data && model.getValue() !== obj.data.yaml) model.setValue(obj.data.yaml)
            }}
          />
        )}
      </div>
    </div>
  )
}
