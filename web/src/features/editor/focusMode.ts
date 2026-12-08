import { useCallback, useEffect, useRef, useState } from 'react'
import { monaco } from './monaco'

/**
 * Editor focus mode for Monaco panes (YAML view, edit).
 *
 * - Outside the editor, the pane's keys work (`Enter` / `i` enter the editor).
 * - Inside it, every key goes to Monaco; `Esc` leaves the editor but keeps the
 *   pane focused. When a Monaco widget is open (find, suggest, hover…), `Esc`
 *   closes the widget first, as usual.
 *
 * Esc is handled per editor instance (`onKeyDown`), not with `addCommand`:
 * Monaco's standalone `addCommand` is global, so with two editors open the
 * last-mounted one's handler would run.
 */
export function useEditorFocusMode(onLeave?: () => void) {
  const editorRef = useRef<monaco.editor.ICodeEditor | null>(null)
  const [inEditor, setInEditor] = useState(false)
  const leaveRef = useRef(onLeave)
  useEffect(() => {
    leaveRef.current = onLeave
  })
  const subs = useRef<monaco.IDisposable[]>([])

  useEffect(() => () => subs.current.forEach((d) => d.dispose()), [])

  const attach = useCallback((ed: monaco.editor.ICodeEditor) => {
    subs.current.forEach((d) => d.dispose())
    editorRef.current = ed
    setInEditor(ed.hasTextFocus())
    subs.current = [
      ed.onDidFocusEditorText(() => setInEditor(true)),
      ed.onDidBlurEditorText(() => setInEditor(false)),
      ed.onKeyDown((e) => {
        if (e.keyCode !== monaco.KeyCode.Escape || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
        if (widgetOpen(ed)) return // let Monaco close the widget
        e.preventDefault()
        e.stopPropagation()
        leave(ed)
        leaveRef.current?.()
      }),
    ]
  }, [])

  const enter = useCallback(() => {
    const ed = editorRef.current
    if (!ed) return false
    ed.focus()
    return true
  }, [])

  return { attach, enter, inEditor, editorRef }
}

function leave(ed: monaco.editor.ICodeEditor) {
  const active = document.activeElement
  if (active instanceof HTMLElement && ed.getContainerDomNode().contains(active)) active.blur()
}

/** A Monaco overlay widget that Esc should close first. */
function widgetOpen(ed: monaco.editor.ICodeEditor): boolean {
  const root = ed.getContainerDomNode()
  return !!root.querySelector(
    '.suggest-widget.visible, .find-widget.visible, .rename-box, .parameter-hints-widget.visible, .monaco-hover:not(.hidden)[aria-hidden="false"], .zone-widget',
  )
}
