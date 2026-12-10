import { useCallback, useEffect, useRef, useState } from 'react'
import type { BindingSpec } from '@/keys/keys'
import { monaco } from './monaco'
import { cursorLineOnEnter, nextScroll, type ScrollMove } from './scroll'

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
    // After scrolling with the pane keys, start where the view is, not at an off-screen cursor.
    const ranges = ed.getVisibleRanges()
    const pos = ed.getPosition()
    if (ranges.length && pos) {
      const first = ranges[0].startLineNumber
      const last = ranges[ranges.length - 1].endLineNumber
      const fullyVisible = ed.getTopForLineNumber(first) >= ed.getScrollTop()
      const line = cursorLineOnEnter(pos.lineNumber, first, last, fullyVisible)
      if (line !== pos.lineNumber) ed.setPosition({ lineNumber: line, column: 1 })
    }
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

/**
 * Keys that scroll a Monaco pane while the pane is focused but the editor isn't, so a YAML
 * view reads without entering the editor. Inside the editor, Monaco has the keys.
 */
export function editorScrollBindings(editorRef: { current: monaco.editor.ICodeEditor | null }, group: string): BindingSpec[] {
  const scroll = (move: ScrollMove) => () => {
    const ed = editorRef.current
    if (!ed) return false
    const next = nextScroll(
      {
        top: ed.getScrollTop(),
        left: ed.getScrollLeft(),
        height: ed.getScrollHeight(),
        view: ed.getLayoutInfo().height,
        lineHeight: ed.getOption(monaco.editor.EditorOption.lineHeight),
      },
      move,
    )
    ed.setScrollPosition({ scrollTop: next.top, scrollLeft: next.left })
  }
  return [
    { keys: ['j', 'arrowdown'], description: 'Scroll down', group, handler: scroll('line-down') },
    { keys: ['k', 'arrowup'], description: 'Scroll up', group, handler: scroll('line-up') },
    { keys: ['pagedown', 'space'], description: 'Page down', group, handler: scroll('page-down') },
    { keys: ['pageup'], description: 'Page up', group, handler: scroll('page-up') },
    { keys: ['home', 'g'], description: 'Scroll to the top', group, handler: scroll('top') },
    { keys: ['end', 'G'], description: 'Scroll to the bottom', group, handler: scroll('bottom') },
    { keys: ['arrowleft', 'h'], description: 'Scroll left', group, handler: scroll('left') },
    { keys: ['arrowright', 'l'], description: 'Scroll right', group, handler: scroll('right') },
  ]
}
