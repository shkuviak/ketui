import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { copyText } from '@/lib/utils'
import { viewMarkdown, type ViewSnapshot } from './viewMarkdown'

/** The resource Panes on screen, by `viewKey`: each one gives what it shows when asked. */
const views = new Map<string, () => ViewSnapshot | undefined>()

export const viewKey = (tabId: string, paneId: string) => `${tabId}:${paneId}`

/** Registers a Pane's view for a copy as Markdown, while it is mounted. */
export function useViewExport(key: string, snapshot: () => ViewSnapshot | undefined) {
  const latest = useRef(snapshot)
  useEffect(() => {
    latest.current = snapshot
  })
  useEffect(() => {
    const get = () => latest.current()
    views.set(key, get)
    return () => {
      if (views.get(key) === get) views.delete(key)
    }
  }, [key])
}

/** Whether a Pane view is registered under one of these keys. */
export function hasView(...keys: string[]): boolean {
  return keys.some((k) => views.has(k))
}

/** Copies the first registered view among `keys` (e.g. the focused Pane, then the Primary Pane) as Markdown. */
export function copyViewMarkdown(...keys: string[]) {
  const get = keys.map((k) => views.get(k)).find((g) => !!g)
  const snap = get?.()
  if (!snap) {
    toast.error('Nothing to copy: no resource table here')
    return
  }
  const md = viewMarkdown(snap, new Date())
  const n = snap.rows.length
  void copyText(md).then((ok) =>
    ok ? toast.success(`Copied ${snap.title} as Markdown`, { description: `${n} row${n === 1 ? '' : 's'}` }) : toast.error('Clipboard unavailable'),
  )
}
