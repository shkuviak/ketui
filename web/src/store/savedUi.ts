import { toast } from 'sonner'
import { create } from 'zustand'
import { api } from '@/api/client'
import { backoffDelay, errorMessage, sleep } from '@/api/errors'
import { bookmarkActions, useBookmarks } from './bookmarks'
import { useCluster } from './cluster'
import { isNewerState, parseState, serializeState, type SavedUi } from './persist'
import { newTabState, tabActions, useTabs } from './tabs'
import { ui, useUi } from './ui'
import { useVisits, visitActions } from './visits'

/** Why the saved UI state can't be read yet ('' = no trouble so far). */
export const useRestoreError = create<{ error: string }>(() => ({ error: '' }))

/**
 * Restores the UI state the user left (Tabs, page history, bookmarks, theme), then keeps it saved. With
 * nothing saved, there is one Tab on the kubeconfig's current Context (US-1.2/1.3). Nothing is written
 * before the saved state was read, nor over the state of a newer KETUI. Returns the way to stop.
 */
export function keepUiState(): () => void {
  const ac = new AbortController()
  let stopSaving = () => {}
  void (async () => {
    const json = await read(ac.signal)
    if (json === undefined) return
    if (!useTabs.getState().hydrated) await restore(parseState(json), ac.signal)
    if (ac.signal.aborted) return
    if (!isNewerState(json)) stopSaving = startSaving()
    else toast.warning('Your Tabs were saved by a newer KETUI', { description: 'Changes made in this window are not saved, to keep them.', duration: Infinity })
  })()
  return () => {
    ac.abort()
    stopSaving()
  }
}

/** Asks until the Backend answers. undefined = stopped before. */
async function read(signal: AbortSignal): Promise<string | undefined> {
  for (let attempt = 0; !signal.aborted; attempt++) {
    try {
      const res = await api().state.getState({}, { signal })
      useRestoreError.setState({ error: '' })
      return res.uiStateJson
    } catch (e) {
      if (signal.aborted) return
      useRestoreError.setState({ error: errorMessage(e) })
      await sleep(backoffDelay(attempt), signal)
    }
  }
}

/** Fills the stores, the Tabs last: they are what the app waits for. */
async function restore(saved: SavedUi | null, signal: AbortSignal) {
  if (saved?.theme) ui.setTheme(saved.theme)
  if (saved?.visits.length) visitActions.hydrate(saved.visits)
  if (saved?.bookmarks.length) bookmarkActions.hydrate(saved.bookmarks)
  if (saved?.tabs.length) {
    tabActions.hydrate(saved.tabs, saved.activeId)
    return
  }
  await contextsLoaded(signal)
  if (signal.aborted) return
  const { contexts } = useCluster.getState()
  const first = contexts.find((c) => c.current) ?? contexts[0]
  tabActions.hydrate(first ? [newTabState(first.name, [first.defaultNamespace || 'default'])] : [], null)
}

function contextsLoaded(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || useCluster.getState().contextsLoaded) return resolve()
    const done = () => {
      unsubscribe()
      signal.removeEventListener('abort', done)
      resolve()
    }
    const unsubscribe = useCluster.subscribe((s) => s.contextsLoaded && done())
    signal.addEventListener('abort', done)
  })
}

/** Saves each change, debounced by 1s, and at once when the page goes away. */
function startSaving(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = ''
  const flush = () => {
    clearTimeout(timer)
    const s = useTabs.getState()
    const json = serializeState(s.tabs, s.activeId, useUi.getState().theme, useVisits.getState().visits, useBookmarks.getState().bookmarks)
    if (json === last) return
    last = json
    api()
      .state.saveState({ uiStateJson: json })
      .catch(() => {
        last = '' // retry on next change
      })
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(flush, 1000)
  }
  const unsubscribe = [
    useTabs.subscribe(schedule),
    useVisits.subscribe(schedule),
    useBookmarks.subscribe(schedule),
    useUi.subscribe((s, p) => {
      if (s.theme !== p.theme) schedule()
    }),
  ]
  window.addEventListener('pagehide', flush)
  return () => {
    unsubscribe.forEach((u) => u())
    window.removeEventListener('pagehide', flush)
    clearTimeout(timer)
  }
}
