import { toast } from 'sonner'
import { parseDocument } from 'yaml'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { refFromSel } from '@/features/actions/navigate'
import { askConfirmName, ensureWritable } from '@/features/actions/protection'
import type { SelRef } from '@/store/tabs'
import { mergeEdits } from './merge'
import { holdsUnsaved, mayDiscard } from './unsaved'

/** A version of the resource in the cluster. */
export interface Version {
  yaml: string
  rv: string
}

export interface EditState {
  status: 'loading' | 'ready' | 'error'
  error: string
  /** The version the edit is based on. */
  base: Version
  text: string
  /** The newer version that made the last apply fail: re-open on it, or discard. */
  conflict: Version | null
  applying: boolean
}

export const isDirty = (s: EditState) => s.status === 'ready' && s.text !== s.base.yaml

export function syntaxErrorCount(text: string): number {
  try {
    return parseDocument(text).errors.length
  } catch {
    return 1
  }
}

/**
 * The edit of one resource in one dock pane, from loading to applying (US-7.1), without its editor. It
 * says itself what happened, in toasts; the results tell the pane whether to change what it shows.
 */
export interface EditSession {
  store: StoreApi<EditState>
  /** Loads the resource and guards the pane's unsaved edits. Returns the way to end the session. */
  open(): () => void
  /** Loads the latest version again, dropping the edits (asks first). */
  reload(): void
  change(text: string): void
  /** Sends the edit. With schema issues, it has to be asked twice for the same text. True = applied. */
  apply(schemaIssues: number): Promise<boolean>
  /** After a conflict: puts the edits on top of the latest version. Returns the new text, if it worked. */
  reopenOnLatest(): string | null
  /** After a conflict: takes the latest version, without the edits. */
  discard(): void
}

export function createEditSession(tabId: string, dockId: string, target: SelRef): EditSession {
  const store = createStore<EditState>(() => ({ status: 'loading', error: '', base: { yaml: '', rv: '' }, text: '', conflict: null, applying: false }))
  const { getState: get, setState: set } = store
  /** The text that may be applied despite its schema issues. */
  let armedText: string | null = null
  /** The current load: an older one that ends later is ignored. */
  let load = 0

  const start = async () => {
    const mine = ++load
    set({ status: 'loading', error: '' })
    try {
      const res = await api().resources.getObject({ ref: refFromSel(target) })
      if (mine === load) set({ status: 'ready', base: { yaml: res.yaml, rv: res.resourceVersion }, text: res.yaml, conflict: null })
    } catch (e) {
      if (mine === load) set({ status: 'error', error: errorMessage(e) })
    }
  }

  return {
    store,
    open() {
      const release = holdsUnsaved(dockId, () => isDirty(get()))
      void start()
      return () => {
        load++
        release()
      }
    },
    reload() {
      if (mayDiscard([{ id: dockId }], 'Discard edits and reload?')) void start()
    },
    change(text) {
      if (text === get().text) return
      armedText = null
      set({ text })
    },
    async apply(schemaIssues) {
      const { status, conflict, applying, text, base } = get()
      if (applying || status !== 'ready' || conflict) return false
      if (syntaxErrorCount(text) > 0) {
        toast.error('Fix YAML syntax errors before applying')
        return false
      }
      if (schemaIssues > 0 && armedText !== text) {
        armedText = text
        toast.warning(`${schemaIssues} schema issue${schemaIssues > 1 ? 's' : ''}`, { description: 'Press Ctrl+S again to apply anyway.' })
        return false
      }
      if (!ensureWritable(target.context)) return false
      const confirmName = await askConfirmName(tabId, target, 'apply')
      if (confirmName === null) return false
      set({ applying: true })
      try {
        const res = await api().resources.apply({ ref: refFromSel(target), yaml: text, resourceVersion: base.rv, confirmName })
        if (res.conflict) {
          set({ conflict: { yaml: res.currentYaml, rv: res.currentResourceVersion } })
          toast.warning('Conflict: the resource changed in the cluster', { description: 'Review the changes, then re-open on the latest version or discard.' })
          return false
        }
        set({ base: { yaml: text, rv: res.resourceVersion } })
        toast.success(`Applied ${target.kind.kind.toLowerCase()}/${target.name}`, { description: res.resourceVersion ? `resourceVersion ${res.resourceVersion}` : undefined })
        return true
      } catch (e) {
        toast.error('Apply failed', { description: errorMessage(e) })
        return false
      } finally {
        set({ applying: false })
      }
    },
    reopenOnLatest() {
      const { conflict, base, text } = get()
      if (!conflict) return null
      try {
        const r = mergeEdits(base.yaml, text, conflict.yaml)
        set({ base: conflict, text: r.text, conflict: null })
        if (r.overlaps.length) toast.warning('Some of your edits override cluster changes', { description: r.overlaps.join(', ') })
        else toast.success('Re-opened on the latest version', { description: 'Your edits are kept and shown as a diff.' })
        return r.text
      } catch (e) {
        toast.error('Could not merge your edits', { description: errorMessage(e) })
        return null
      }
    },
    discard() {
      const { conflict } = get()
      if (conflict) set({ base: conflict, text: conflict.yaml, conflict: null })
    },
  }
}
