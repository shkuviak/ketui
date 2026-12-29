import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Copy, TriangleAlert, X } from 'lucide-react'
import { toast } from 'sonner'
import { LogEntry_Level, type LogEntry } from '@/gen/ketui/v1/diagnostics_pb'
import { PaneToolbar, ToolbarButton, ToolbarToggle } from '@/features/logs/toolbar'
import { copyText } from '@/lib/utils'
import { ui } from '@/store/ui'
import { Disconnected } from './Disconnected'
import { attrsText, clockTime, filterLogs, LEVEL_NAME, logLine } from './logs'
import { useBackendLogs } from './store'

/** How many log lines are drawn; the filter searches all of them. */
const SHOWN_LOGS = 500

const LEVEL_CLASS: Record<LogEntry_Level, string> = {
  [LogEntry_Level.UNSPECIFIED]: 'text-fg-subtle',
  [LogEntry_Level.DEBUG]: 'text-fg-subtle',
  [LogEntry_Level.INFO]: 'text-fg-muted',
  [LogEntry_Level.WARN]: 'text-warning',
  [LogEntry_Level.ERROR]: 'text-error',
}

/** The Backend logs, live, with a filter. */
export function LogsView() {
  const { data, live, message } = useBackendLogs()
  const [filter, setFilter] = useState('')
  const [warnings, setWarnings] = useState(false)
  const matching = useMemo(() => filterLogs(data, filter, warnings), [data, filter, warnings])
  const shown = matching.slice(-SHOWN_LOGS)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  // Follow the logs while scrolled to the bottom.
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [matching])

  const copy = () => void copyText(matching.map(logLine).join('\n')).then((ok) => (ok ? toast.success('Copied the logs') : toast.error('Clipboard unavailable')))

  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      <PaneToolbar>
        <span className="font-medium text-fg">Backend logs</span>
        {!live && <Disconnected message={message} />}
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return
            if (filter) setFilter('')
            else e.currentTarget.blur()
          }}
          placeholder="Filter"
          aria-label="Filter the Backend logs"
          spellCheck={false}
          className="mono ml-2 h-6 min-w-0 flex-1 rounded-md border border-border bg-bg px-2 text-xs outline-none placeholder:text-fg-subtle focus:border-accent"
        />
        <ToolbarToggle pressed={warnings} onClick={() => setWarnings(!warnings)} label="Warnings" tip="Only warnings and errors" icon={<TriangleAlert />} />
        <ToolbarButton onClick={copy} tip="Copy the logs shown by the filter" disabled={!matching.length}>
          <Copy />
        </ToolbarButton>
        <ToolbarButton onClick={() => ui.toggleDiagnostics(false)} tip="Close the diagnostics">
          <X />
          <span className="sr-only">Close the diagnostics</span>
        </ToolbarButton>
      </PaneToolbar>
      <div
        ref={scroller}
        role="log"
        aria-label="Backend logs"
        className="mono min-h-0 flex-1 overflow-auto px-3 py-1 text-xs leading-[18px]"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {matching.length > shown.length && <div className="text-fg-subtle">… {(matching.length - shown.length).toLocaleString()} earlier lines: filter to find them</div>}
        {live && !shown.length && <div className="text-fg-subtle">{data.length ? 'No line matches.' : 'No logs yet.'}</div>}
        {shown.map((e) => (
          <LogLine key={String(e.seq)} entry={e} />
        ))}
      </div>
    </div>
  )
}

function LogLine({ entry: e }: { entry: LogEntry }) {
  return (
    <div className="break-words whitespace-pre-wrap">
      <span className="text-fg-subtle">{clockTime(e)}</span> <span className={LEVEL_CLASS[e.level]}>{LEVEL_NAME[e.level].padEnd(5)}</span> <span className="text-fg">{e.message}</span>{' '}
      <span className="text-fg-muted">{attrsText(e)}</span>
    </div>
  )
}
