import { create } from 'zustand'
import { kindKey, type KindId } from '@/lib/k8s'
import type { Tab } from './tabs'

/**
 * A saved filter (US-5.12), usable in any Context. Alone it applies to whatever the Primary Pane
 * shows, and stays when the kind changes. With a `page` it also opens a kind and Namespace Scope.
 */
export interface Bookmark {
  /** Empty only with a `page`. */
  filter: string
  page?: { kind: KindId; /** Empty = all namespaces. */ namespaces: string[] }
}

export const MAX_BOOKMARKS = 100

export const useBookmarks = create<{ bookmarks: Bookmark[] }>(() => ({ bookmarks: [] }))

/** Identity of a bookmark: saving the same filter (and page) twice keeps one. */
export function bookmarkKey(b: Bookmark): string {
  const page = b.page ? `${kindKey(b.page.kind)}|${[...b.page.namespaces].sort().join(',')}` : ''
  return `${page}|${b.filter}`
}

/** What can be bookmarked from a Tab's Primary Pane: its filter alone (when set), and its page. */
export function bookmarksOf(tab: Tab): Bookmark[] {
  const filter = tab.primary.filter?.trim() ?? ''
  const page = { kind: tab.primary.kind, namespaces: tab.overrides.primary?.namespaces ?? tab.namespaces }
  return [...(filter ? [{ filter }] : []), { filter, page }]
}

export function isBookmarkedFilter(filter: string | undefined): boolean {
  const text = filter?.trim()
  return !!text && useBookmarks.getState().bookmarks.some((b) => !b.page && b.filter === text)
}

export const bookmarkActions = {
  hydrate(bookmarks: Bookmark[]) {
    useBookmarks.setState({ bookmarks: bookmarks.slice(0, MAX_BOOKMARKS) })
  },
  /** Puts `b` first: a new bookmark, or one just used. */
  touch(b: Bookmark) {
    const key = bookmarkKey(b)
    useBookmarks.setState((s) => ({ bookmarks: [b, ...s.bookmarks.filter((x) => bookmarkKey(x) !== key)].slice(0, MAX_BOOKMARKS) }))
  },
  remove(key: string) {
    useBookmarks.setState((s) => ({ bookmarks: s.bookmarks.filter((b) => bookmarkKey(b) !== key) }))
  },
}
