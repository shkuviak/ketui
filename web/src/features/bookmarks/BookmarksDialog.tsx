import { useEffect, useMemo, useState } from 'react'
import { Command } from 'cmdk'
import { Bookmark as BookmarkIcon, BookmarkPlus, CornerDownLeft } from 'lucide-react'
import { toast } from 'sonner'
import { Dialog } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { bookmarkActions, bookmarkKey, bookmarksOf, useBookmarks, type Bookmark } from '@/store/bookmarks'
import { scopeText } from '@/store/scope'
import { tabActions, useActiveTab } from '@/store/tabs'
import { ui, useUi } from '@/store/ui'
import { pageLabel } from '@/store/visits'

/** `/api`, `Pods · payments · /api`. */
function bookmarkLabel(b: Bookmark): string {
  const page = b.page ? [pageLabel(b.page), scopeText(b.page.namespaces)] : []
  return [...page, ...(b.filter ? [`/${b.filter}`] : [])].join(' · ')
}

function matches(b: Bookmark, query: string): boolean {
  const label = bookmarkLabel(b).toLowerCase()
  return query.toLowerCase().split(/\s+/).every((word) => label.includes(word))
}

const SAVE = 'save:'
const ITEM =
  'group flex h-8 cursor-default items-center gap-2.5 rounded-md px-2 text-sm text-fg data-[selected=true]:bg-bg-muted [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-fg-subtle'

/** `B` (Alt B in inputs): apply a bookmark, or save the Primary Pane's filter or page (US-5.12). */
export function BookmarksDialog() {
  const open = useUi((s) => s.overlay?.type === 'bookmarks')
  const tab = useActiveTab()
  const bookmarks = useBookmarks((s) => s.bookmarks)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState('')

  const list = useMemo(() => bookmarks.filter((b) => matches(b, query.trim())), [bookmarks, query])
  const saved = new Set(bookmarks.map(bookmarkKey))
  const unsaved = tab && !query.trim() ? bookmarksOf(tab).filter((b) => !saved.has(bookmarkKey(b))) : []

  // On open: on "save" when the filter is new, else on the last used bookmark.
  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    const newFilter = unsaved.find((b) => !b.page)
    const first = bookmarks[0] ?? unsaved[0]
    if (newFilter) setCursor(SAVE + bookmarkKey(newFilter))
    else if (first) setCursor((bookmarks[0] ? '' : SAVE) + bookmarkKey(first))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  // Typing: the first match takes the cursor.
  useEffect(() => {
    if (open && query) setCursor(list[0] ? bookmarkKey(list[0]) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  const save = (b: Bookmark) => {
    ui.close()
    bookmarkActions.touch(b)
    toast.success(`Bookmarked ${bookmarkLabel(b)}`)
  }
  const apply = (b: Bookmark) => {
    ui.close()
    if (!tab) return
    bookmarkActions.touch(b)
    // No filter: the Layout's default one.
    if (b.page) tabActions.restore(tab.id, { ...b.page, filter: b.filter || undefined })
    else tabActions.setFilter(tab.id, 'primary', b.filter)
  }
  const remove = (key: string) => {
    const i = list.findIndex((b) => bookmarkKey(b) === key)
    if (i < 0) return
    const next = list[i + 1] ?? list[i - 1]
    bookmarkActions.remove(key)
    setCursor(next ? bookmarkKey(next) : '')
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && ui.close()} scope="overlay:bookmarks" top label="Bookmarks">
      <Command
        shouldFilter={false}
        loop
        value={cursor}
        onValueChange={setCursor}
        label="Bookmarks"
        className="flex max-h-[min(520px,70vh)] flex-col"
        onKeyDown={(e) => {
          if (e.key === 'Delete' && e.shiftKey) {
            e.preventDefault()
            remove(cursor)
          }
        }}
      >
        <div className="flex items-center gap-2 border-b border-border px-3.5">
          <BookmarkIcon className="size-3.5 shrink-0 text-fg-subtle" />
          <Command.Input
            data-autofocus
            value={query}
            onValueChange={setQuery}
            placeholder="Search bookmarks: filter, kind, namespace…"
            className="h-11 min-w-0 flex-1 bg-transparent text-[13.5px] text-fg outline-none placeholder:text-fg-subtle"
          />
        </div>
        <Command.List className="min-h-0 flex-1 overflow-y-auto p-1.5">
          <Command.Empty className="px-3 py-8 text-center text-sm text-fg-muted">{bookmarks.length ? 'No bookmark matches' : 'No bookmarks yet'}</Command.Empty>
          {unsaved.map((b) => (
            <Command.Item key={SAVE + bookmarkKey(b)} value={SAVE + bookmarkKey(b)} onSelect={() => save(b)} className={ITEM}>
              <BookmarkPlus />
              <span className="shrink-0 text-fg-muted">{b.page ? 'Save this page' : 'Save this filter'}</span>
              <span className="mono min-w-0 truncate text-[12.5px]">{bookmarkLabel(b)}</span>
              <span className="flex-1" />
              <CornerDownLeft className="hidden group-data-[selected=true]:block" />
            </Command.Item>
          ))}
          {list.map((b) => (
            <Command.Item key={bookmarkKey(b)} value={bookmarkKey(b)} onSelect={() => apply(b)} className={ITEM}>
              <BookmarkIcon />
              <span className="mono min-w-0 truncate text-[12.5px]">{bookmarkLabel(b)}</span>
              <span className="flex-1" />
              {!b.page && <span className="shrink-0 text-2xs text-fg-subtle">any kind</span>}
              <CornerDownLeft className="hidden group-data-[selected=true]:block" />
            </Command.Item>
          ))}
        </Command.List>
        <div className="flex items-center gap-3 border-t border-border bg-bg-subtle px-3.5 py-2 text-xs text-fg-subtle">
          <span className="flex items-center gap-1">
            <Kbd>↵</Kbd> apply or save
          </span>
          <span className="flex items-center gap-1">
            <Kbd>⇧ Del</Kbd> remove
          </span>
        </div>
      </Command>
    </Dialog>
  )
}
