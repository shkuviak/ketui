import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { parse as parseYaml } from 'yaml'
import { toast } from 'sonner'
import {
  ArrowDownToLine,
  ChevronDown,
  Clock,
  Copy,
  Download,
  Filter,
  History,
  Search,
  WrapText,
  X,
} from 'lucide-react'
import { api } from '@/api/client'
import { refFromSel } from '@/features/actions/navigate'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { isPod } from '@/lib/k8s'
import { cn, copyText } from '@/lib/utils'
import { tabActions } from '@/store/tabs'
import { findSummaryInFeeds } from '@/store/feed'
import { Kbd } from '@/components/ui/kbd'
import { LogRow } from './LogRow'
import { PaneToolbar, StatusDot, ToolbarButton, ToolbarSep, ToolbarToggle } from './toolbar'
import { LOG_RANGES, MAX_LINES, useLogStream, type LogRange, type LogStatus } from './useLogStream'
import { stripAnsi } from './ansi'

const ROW_H = 18

function useContainerNames(pane: DockPaneProps<'logs'>['pane']) {
  const [names, setNames] = useState<string[]>([])
  const { target } = pane
  useEffect(() => {
    let cancelled = false
    const ref = isPod(target.kind) || !pane.opts.pod ? refFromSel(target) : refFromSel({ ...target, kind: { group: '', version: 'v1', kind: 'Pod' }, name: pane.opts.pod, uid: '' })
    api()
      .resources.getObject({ ref })
      .then((res) => {
        if (cancelled) return
        const obj = parseYaml(res.yaml) as Record<string, unknown> | null
        type PodSpec = { containers?: Array<{ name?: string }>; initContainers?: Array<{ name?: string }> }
        const spec = (obj?.spec ?? {}) as Record<string, unknown>
        const tmpl = (spec.template as { spec?: PodSpec } | undefined)?.spec
        const jobTmpl = (spec.jobTemplate as { spec?: { template?: { spec?: PodSpec } } } | undefined)?.spec?.template?.spec
        const podSpec = (tmpl ?? jobTmpl ?? spec) as PodSpec
        const list = [...(podSpec.initContainers ?? []), ...(podSpec.containers ?? [])].map((c) => c.name ?? '').filter(Boolean)
        setNames(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [target, pane.opts.pod])
  return names
}

const statusTone: Record<LogStatus, { tone: 'ok' | 'warning' | 'error' | 'muted' | 'progressing'; label: string }> = {
  connecting: { tone: 'progressing', label: 'connecting' },
  streaming: { tone: 'ok', label: 'live' },
  ended: { tone: 'muted', label: 'ended' },
  reconnecting: { tone: 'warning', label: 'reconnecting' },
  error: { tone: 'error', label: 'error' },
}

export default function LogsPane({ tab, pane, focused, visible, onClose, onUpdate }: DockPaneProps<'logs'>) {
  const scope = dockScope(pane)
  const context = pane.target.context
  const container = pane.opts.container ?? ''
  const [previous, setPrevious] = useState(false)
  const [follow, setFollow] = useState(true)
  const [wrap, setWrap] = useState(false)
  const [showTs, setShowTs] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [matchIdx, setMatchIdx] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [unseen, setUnseen] = useState(0)
  const [range, setRange] = useState<LogRange>(LOG_RANGES[0])
  // Filter mode (US-8.2): only the lines matching the search are shown.
  const [only, setOnly] = useState(false)

  // Workload with a chosen pod → stream that pod; otherwise the target itself (all pods).
  const ref = useMemo(() => {
    if (!isPod(pane.target.kind) && pane.opts.pod) {
      return refFromSel({ context, kind: { group: '', version: 'v1', kind: 'Pod' }, name: pane.opts.pod, namespace: pane.target.namespace, uid: '' })
    }
    return refFromSel(pane.target)
  }, [context, pane.target, pane.opts.pod])

  // Bulk logs (user-specs §7.6): more pods / workloads interleaved in one stream.
  const extra = pane.opts.refs
  const refs = useMemo(() => (extra ?? []).map((r) => refFromSel(r)), [extra])
  const refsKey = refs.map((r) => `${r.context}/${r.namespace}/${r.kind?.kind}/${r.name}`).join(',')
  const streamKey = `${context}|${ref.namespace}|${ref.kind?.kind}|${ref.name}|${refsKey}|${container}|${previous}|${range.id}|${nonce}`
  const { lines, version, status, message, containers: seen, pods } = useLogStream({ ref, refs, container, previous, range, nonce }, streamKey)
  const declared = useContainerNames(pane)
  const containerList = useMemo(() => {
    const s = new Set([...declared, ...seen])
    return [...s]
  }, [declared, seen])

  // A Pod's container that restarted: its crash is in the previous instance's logs (US-8.7). Read
  // from the Pod's row in the shared feeds, refreshed as the Pane re-renders.
  const podRow = isPod(pane.target.kind) && !refs.length ? findSummaryInFeeds(pane.target) : undefined
  const podContainers = podRow?.detail.case === 'pod' ? podRow.detail.value.containers.filter((c) => !c.init) : []
  const shownContainer = container && container !== '*' ? podContainers.find((c) => c.name === container) : podContainers[0]
  const restarts = container === '*' ? 0 : (shownContainer?.restarts ?? 0)

  const multiPod = refs.length > 0 || (!isPod(pane.target.kind) && !pane.opts.pod)
  const showPod = multiPod && (pods.length > 1 || !isPod(pane.target.kind) || refs.length > 0)
  const showContainer = container === '*'

  // ---------- search ----------
  const q = query.toLowerCase()
  const matches = useMemo(() => {
    if (!q) return [] as number[]
    const out: number[] = []
    for (let i = 0; i < lines.length; i++) if (lines[i].plain.includes(q)) out.push(i)
    return out
    // `version` tracks in-place mutation of `lines`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, version, lines])
  // What the list shows: every line, or (filter mode) the matching ones. Indices below are rows of
  // that view; `matches` index `lines`.
  const shown = only && q ? matches : null
  const count = shown ? shown.length : lines.length
  const lineAt = (i: number) => (shown ? lines[shown[i]] : lines[i])
  const viewMatches = useMemo(() => (shown ? shown.map((_, k) => k) : matches), [shown, matches])
  const currentLine = viewMatches.length ? viewMatches[Math.min(matchIdx, viewMatches.length - 1)] : -1

  // ---------- virtual list ----------
  const scrollRef = useRef<HTMLDivElement>(null)
  const virt = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 24,
    getItemKey: (i) => lineAt(i)?.id ?? i,
  })
  useEffect(() => {
    virt.measure()
  }, [wrap, showTs, virt, shown])

  const followRef = useRef(follow)
  followRef.current = follow
  const lastTop = useRef(0)
  const prevCount = useRef(0)

  // Auto-scroll on new lines while following; count unseen lines while paused.
  useLayoutEffect(() => {
    const added = lines.length - prevCount.current
    prevCount.current = lines.length
    if (!count) return
    if (followRef.current) {
      virt.scrollToIndex(count - 1, { align: 'end' })
    } else if (added > 0) {
      setUnseen((u) => u + added)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version])

  const resume = useCallback(() => {
    setFollow(true)
    setUnseen(0)
    if (count) virt.scrollToIndex(count - 1, { align: 'end' })
  }, [count, virt])

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    // Scrolling up pauses follow (US-8.4); reaching the bottom again resumes it.
    if (el.scrollTop < lastTop.current - 2 && !atBottom && followRef.current) setFollow(false)
    else if (atBottom && !followRef.current && el.scrollTop > lastTop.current) {
      setFollow(true)
      setUnseen(0)
    }
    lastTop.current = el.scrollTop
  }

  const jumpToMatch = useCallback(
    (delta: number) => {
      if (!viewMatches.length) return
      const next = (Math.min(matchIdx, viewMatches.length - 1) + delta + viewMatches.length) % viewMatches.length
      setMatchIdx(next)
      setFollow(false)
      virt.scrollToIndex(viewMatches[next], { align: 'center' })
    },
    [viewMatches, matchIdx, virt],
  )

  // Keep the current match index in range when the query changes.
  useEffect(() => {
    setMatchIdx(Math.max(0, matches.length - 1))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q])

  // ---------- actions ----------
  const searchInput = useRef<HTMLInputElement>(null)
  const openSearch = () => {
    setSearchOpen(true)
    requestAnimationFrame(() => searchInput.current?.select())
  }
  const closeSearch = () => {
    setSearchOpen(false)
    setQuery('')
    setOnly(false)
    scrollRef.current?.focus()
  }
  // Like less: ↵ or Esc in the box hands the keys back to the lines and keeps the query, so
  // n / N / ⇧F work; Esc there then clears it.
  const leaveSearch = () => scrollRef.current?.focus()
  const setContainer = (c: string) => {
    if (onUpdate) onUpdate({ container: c })
    else tabActions.updateDock(tab.id, pane.id, { container: c })
    setMenuOpen(false)
  }
  // Copy and download take what is shown: the filtered lines in filter mode.
  const plainText = () =>
    (shown ? shown.map((i) => lines[i]) : lines)
      .filter((l) => !l.notice)
      .map((l) => [showTs && l.timestamp, showPod && l.pod, showContainer && l.container && `[${l.container}]`, stripAnsi(l.text)].filter(Boolean).join(' '))
      .join('\n')
  const copyAll = async () => {
    if (await copyText(plainText())) toast.success(`Copied ${count.toLocaleString()} lines`)
    else toast.error('Clipboard not available')
  }
  const download = () => {
    const blob = new Blob([plainText() + '\n'], { type: 'text/plain' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${pane.opts.pod ?? pane.target.name}${refs.length ? `-and-${refs.length}-more` : ''}${container && container !== '*' ? '-' + container : ''}${previous ? '-previous' : ''}${shown ? '-filtered' : ''}.log`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  // ---------- keyboard ----------
  useScope(scope, LEVEL.panel, focused && visible)
  useScope(`${scope}:containers`, LEVEL.panel + 1, focused && visible && menuOpen, true)
  const g = 'Logs'
  useKeys(scope, [
    { keys: ['f'], description: 'Toggle follow', group: g, handler: () => (followRef.current ? setFollow(false) : resume()) },
    { keys: ['w'], description: 'Toggle wrap', group: g, handler: () => setWrap((w) => !w) },
    { keys: ['t'], description: 'Toggle timestamps', group: g, handler: () => setShowTs((t) => !t) },
    { keys: ['/'], description: 'Search', group: g, handler: openSearch },
    { keys: ['n'], description: 'Next match', group: g, handler: () => jumpToMatch(1) },
    { keys: ['N'], description: 'Previous match', group: g, handler: () => jumpToMatch(-1) },
    { keys: ['p'], description: 'Toggle previous container instance', group: g, handler: () => setPrevious((p) => !p) },
    { keys: ['s'], description: 'Time range: last 500 lines, 5m, 1h, 24h, all', group: g, handler: () => setRange((r) => LOG_RANGES[(LOG_RANGES.indexOf(r) + 1) % LOG_RANGES.length]) },
    {
      keys: ['F'],
      description: 'Show only lines matching the search',
      group: g,
      handler: () => {
        if (!searchOpen) openSearch()
        setOnly((o) => !o)
      },
    },
    { keys: ['c'], description: 'Choose container', group: g, handler: () => setMenuOpen(true) },
    { keys: ['G'], description: 'Jump to end and follow', group: g, handler: resume },
    {
      keys: ['g'],
      description: 'Jump to start',
      group: g,
      handler: () => {
        setFollow(false)
        virt.scrollToIndex(0, { align: 'start' })
      },
    },
    { keys: ['j', 'arrowdown'], description: 'Scroll down', group: g, hidden: true, handler: () => scrollRef.current?.scrollBy({ top: ROW_H * 3 }) },
    { keys: ['k', 'arrowup'], description: 'Scroll up', group: g, hidden: true, handler: () => scrollRef.current?.scrollBy({ top: -ROW_H * 3 }) },
    { keys: ['pagedown', ' '], description: 'Page down', group: g, hidden: true, handler: () => scrollRef.current?.scrollBy({ top: (scrollRef.current?.clientHeight ?? 300) - ROW_H * 2 }) },
    { keys: ['pageup'], description: 'Page up', group: g, hidden: true, handler: () => scrollRef.current?.scrollBy({ top: -((scrollRef.current?.clientHeight ?? 300) - ROW_H * 2) }) },
    {
      keys: ['escape'],
      description: 'Clear search / close search',
      group: g,
      inInput: true,
      handler: () => {
        if (document.activeElement === searchInput.current) leaveSearch()
        else if (searchOpen || query) closeSearch()
        else return false
      },
    },
    { keys: ['q'], description: 'Close logs', group: g, handler: onClose },
  ])

  // Container menu keyboard: digits pick, Esc closes.
  const menuItems = useMemo(() => [{ value: '*', label: 'All containers' }, ...containerList.map((c) => ({ value: c, label: c }))], [containerList])
  const [menuSel, setMenuSel] = useState(0)
  useEffect(() => {
    if (menuOpen) setMenuSel(Math.max(0, menuItems.findIndex((m) => m.value === container)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuOpen])
  useKeys(`${scope}:containers`, [
    { keys: ['j', 'arrowdown'], description: 'Next container', group: g, hidden: true, handler: () => setMenuSel((i) => Math.min(menuItems.length - 1, i + 1)) },
    { keys: ['k', 'arrowup'], description: 'Previous container', group: g, hidden: true, handler: () => setMenuSel((i) => Math.max(0, i - 1)) },
    { keys: ['enter'], description: 'Pick container', group: g, handler: () => menuItems[menuSel] && setContainer(menuItems[menuSel].value) },
    { keys: ['escape', 'c', 'q'], description: 'Close container menu', group: g, handler: () => setMenuOpen(false) },
    ...menuItems.slice(0, 9).map((m, i) => ({ keys: [String(i + 1)], description: `Pick ${m.label}`, group: g, hidden: true, handler: () => setContainer(m.value) })),
  ])

  const st = statusTone[status]
  const containerLabel = container === '*' ? 'all containers' : container || 'default container'
  const items = virt.getVirtualItems()

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <PaneToolbar>
        <div className="mr-1 flex min-w-0 items-center gap-1.5">
          <span className="mono truncate text-fg" title={refs.length ? [pane.target, ...(extra ?? [])].map((r) => `${r.kind.kind.toLowerCase()}/${r.name}`).join('\n') : undefined}>
            {pane.opts.pod ?? pane.target.name}
          </span>
          {refs.length > 0 && <span className="shrink-0 rounded bg-accent-soft px-1 text-2xs font-medium text-accent">+{refs.length} more</span>}
          {multiPod && <span className="shrink-0 rounded bg-bg-muted px-1 text-2xs text-fg-muted">{refs.length ? `${pods.length || '…'} pods interleaved` : 'all pods'}</span>}
          <div className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((o) => !o)}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-fg-muted hover:bg-bg-muted hover:text-fg"
            >
              <span className="mono">{containerLabel}</span>
              <ChevronDown className="size-3" />
              <Kbd className="h-4 min-w-4 px-0.5 text-[10px]">c</Kbd>
            </button>
            {menuOpen && (
              <>
                <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
                <div className="absolute left-0 top-7 z-30 min-w-48 overflow-hidden rounded-lg border border-border bg-bg-elevated py-1 shadow-pop animate-pop-in">
                  {menuItems.map((m, i) => (
                    <button
                      key={m.value}
                      type="button"
                      onMouseEnter={() => setMenuSel(i)}
                      onClick={() => setContainer(m.value)}
                      className={cn('flex w-full items-center gap-2 px-2.5 py-1 text-left text-xs', i === menuSel ? 'bg-row-selected-focus text-fg' : 'text-fg-muted')}
                    >
                      <span className="w-3 text-fg-subtle">{i < 9 ? i + 1 : ''}</span>
                      <span className={cn(m.value !== '*' && 'mono')}>{m.label}</span>
                      {container === m.value && <span className="ml-auto text-accent">●</span>}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          {previous && <span className="rounded bg-warning/15 px-1.5 text-2xs font-medium text-warning">previous instance</span>}
        </div>
        <ToolbarSep />
        <ToolbarToggle pressed={follow} onClick={() => (follow ? setFollow(false) : resume())} label="Follow" hotkey="f" icon={<ArrowDownToLine />} />
        <ToolbarToggle pressed={wrap} onClick={() => setWrap((w) => !w)} label="Wrap" hotkey="w" icon={<WrapText />} />
        <ToolbarToggle pressed={showTs} onClick={() => setShowTs((t) => !t)} label="Time" hotkey="t" icon={<Clock />} />
        <ToolbarToggle pressed={previous} onClick={() => setPrevious((p) => !p)} label="Previous" hotkey="p" icon={<History />} />
        <ToolbarToggle pressed={searchOpen} onClick={() => (searchOpen ? closeSearch() : openSearch())} label="Search" hotkey="/" icon={<Search />} />
        <ToolbarToggle pressed={only} onClick={() => setOnly((o) => !o)} label="Only matches" hotkey="⇧F" icon={<Filter />} />
        <ToolbarButton onClick={() => setRange((r) => LOG_RANGES[(LOG_RANGES.indexOf(r) + 1) % LOG_RANGES.length])} tip="Time range (s)">
          <span className="mono text-2xs" data-testid="log-range">
            {range.label}
          </span>
        </ToolbarButton>
        <div className="ml-auto flex items-center gap-2">
          <Tipless message={message} status={status} />
          <StatusDot tone={st.tone} label={st.label} pulse={status === 'connecting' || status === 'reconnecting'} />
          <span className="tabular-nums text-fg-subtle">
            {shown ? `${count.toLocaleString()} of ` : ''}
            {lines.length.toLocaleString()}
            {lines.length >= MAX_LINES ? '+' : ''} lines
          </span>
          <ToolbarSep />
          <ToolbarButton onClick={copyAll} tip="Copy all lines">
            <Copy />
          </ToolbarButton>
          <ToolbarButton onClick={download} tip="Download">
            <Download />
          </ToolbarButton>
          {(status === 'ended' || status === 'error') && (
            <ToolbarButton onClick={() => setNonce((n) => n + 1)} tip="Restart stream">
              Restart
            </ToolbarButton>
          )}
        </div>
      </PaneToolbar>

      {searchOpen && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-bg px-2">
          <Search className="size-3.5 text-fg-subtle" />
          <input
            ref={searchInput}
            value={query}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                jumpToMatch(e.shiftKey ? -1 : 1)
                leaveSearch()
              }
            }}
            placeholder="Search logs…"
            className="mono h-6 min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-fg-subtle"
          />
          <span className="text-xs tabular-nums text-fg-subtle">
            {q ? (viewMatches.length ? `${Math.min(matchIdx, viewMatches.length - 1) + 1}/${viewMatches.length}` : 'no matches') : ''}
          </span>
          {only && <span className={cn('rounded px-1 text-2xs', q ? 'bg-accent-soft text-accent' : 'bg-bg-muted text-fg-subtle')}>{q ? 'only matches' : 'only matches: type a search'}</span>}
          <span className="flex items-center gap-1 text-2xs text-fg-subtle">
            <Kbd>↵</Kbd> done, then <Kbd>n</Kbd>/<Kbd>N</Kbd> next/prev <Kbd>⇧F</Kbd> only matches <Kbd>Esc</Kbd> clear
          </span>
          <button type="button" onClick={closeSearch} className="rounded p-0.5 text-fg-subtle hover:bg-bg-muted hover:text-fg">
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {restarts > 0 && !previous && (
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border bg-warning/8 px-2 text-xs text-warning" data-testid="restart-hint">
          <History className="size-3.5" />
          <span>
            <span className="mono">{shownContainer?.name}</span> restarted {restarts}×: the last crash is in the previous instance's logs.
          </span>
          <button type="button" onClick={() => setPrevious(true)} className="ml-auto flex items-center gap-1 rounded px-1 hover:bg-warning/15">
            Show <Kbd>p</Kbd>
          </button>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          tabIndex={-1}
          onScroll={onScroll}
          className={cn('mono absolute inset-0 overflow-auto leading-[18px] text-fg outline-none', !wrap && 'overflow-x-auto')}
        >
          {count === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-fg-subtle">
              {shown && lines.length ? `No lines match “${query}”` : status === 'connecting' ? 'Waiting for logs…' : status === 'error' ? message || 'Failed to load logs' : previous ? 'No previous instance logs' : 'No log lines yet'}
            </div>
          ) : (
            <div style={{ height: virt.getTotalSize(), position: 'relative', minWidth: wrap ? undefined : 'max-content' }}>
              <div style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${items[0]?.start ?? 0}px)` }}>
                {items.map((vi) => {
                  const entry = lineAt(vi.index)
                  if (!entry) return null
                  return (
                    <div key={vi.key} data-index={vi.index} ref={wrap ? virt.measureElement : undefined} style={wrap ? undefined : { height: ROW_H }}>
                      <LogRow
                        entry={entry}
                        showTs={showTs}
                        showPod={showPod}
                        showContainer={showContainer}
                        wrap={wrap}
                        query={q}
                        current={vi.index === currentLine}
                      />
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
        {!follow && count > 0 && (
          <button
            type="button"
            onClick={resume}
            className="absolute inset-x-0 bottom-3 mx-auto flex w-fit items-center gap-2 rounded-full border border-border bg-bg-elevated px-3 py-1 text-xs text-fg-muted shadow-pop animate-pop-in hover:text-fg"
          >
            <span className="size-1.5 rounded-full bg-warning" />
            Paused
            {unseen > 0 && <span className="text-accent">↓ {unseen.toLocaleString()} new</span>}
            <span className="flex items-center gap-1 text-fg-subtle">
              <Kbd>⇧ G</Kbd> resume
            </span>
          </button>
        )}
      </div>
    </div>
  )
}

function Tipless({ message, status }: { message: string; status: LogStatus }) {
  if (!message || status === 'streaming') return null
  return (
    <span className="max-w-[28ch] truncate text-warning" title={message}>
      {message}
    </span>
  )
}
