import { useEffect, useMemo, useRef, useState } from 'react'
import { Copy, RotateCw } from 'lucide-react'
import { toast } from 'sonner'
import { ErrorState, LiveBadge, ResourceTitle, Spinner, Toolbar } from './common'
import { useFlash, useLiveObject, useReloadOnChange } from './live'
import { useAsync } from './hooks'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { refFromSel } from '@/features/actions/navigate'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { cn, copyText } from '@/lib/utils'

const KEY_RE = /^(\s*)([A-Za-z][\w .()/-]*?):(\s+|$)(.*)$/

function DescribeLine({ line }: { line: string }) {
  const m = KEY_RE.exec(line)
  if (!m) {
    const warn = /\bWarning\b/.test(line)
    return <div className={cn('whitespace-pre', warn ? 'text-warning' : 'text-fg')}>{line || ' '}</div>
  }
  const [, indent, key, sep, value] = m
  const header = indent.length === 0 && value === ''
  return (
    <div className="whitespace-pre">
      {indent}
      <span className={header ? 'font-semibold text-fg' : 'text-fg-muted'}>{key}:</span>
      {sep}
      <span className={cn('text-fg', /^(False|Failed|Error|CrashLoopBackOff|NotReady)\b/.test(value) && 'text-error', /^(True|Running|Ready)\b/.test(value) && 'text-ok')}>{value}</span>
    </div>
  )
}

/** kubectl-describe-like view (`d`). */
export default function DescribePane({ tab, pane, focused }: DockPaneProps) {
  const { target } = pane
  const res = useAsync(() => api().resources.describe({ ref: refFromSel(tab.context, target) }), [tab.context, target.uid, target.name, target.namespace])
  const scroller = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => (res.data?.text ?? '').split('\n'), [res.data])

  // Live: refetch when the resource changes (US-7.7). Describe has no revision of its own, so the
  // live one at the time the text arrived stands for it.
  const live = useLiveObject(tab.context, target)
  const [loadedRv, setLoadedRv] = useState<string | undefined>(undefined)
  const liveRv = useRef(live.rv)
  liveRv.current = live.rv
  useEffect(() => {
    if (res.data) setLoadedRv(liveRv.current)
  }, [res.data])
  useEffect(() => {
    if (res.data && loadedRv === undefined && live.rv) setLoadedRv(live.rv)
  }, [res.data, loadedRv, live.rv])
  useReloadOnChange(live.rv, loadedRv, res.reload, !live.gone)
  const flash = useFlash(res.data?.text)

  const scope = dockScope(pane)
  useScope(scope, LEVEL.panel, focused)
  const scrollBy = (dy: number) => scroller.current?.scrollBy({ top: dy })
  const copy = async () => {
    if (res.data && (await copyText(res.data.text))) toast.success('Description copied')
  }
  useKeys(scope, [
    { keys: ['R'], description: 'Refresh', group: 'Describe', handler: () => res.reload() },
    { keys: ['j', 'arrowdown'], description: 'Scroll down', group: 'Describe', handler: () => scrollBy(40) },
    { keys: ['k', 'arrowup'], description: 'Scroll up', group: 'Describe', handler: () => scrollBy(-40) },
    { keys: ['pagedown', ' '], description: 'Page down', group: 'Describe', handler: () => scrollBy((scroller.current?.clientHeight ?? 300) - 40) },
    { keys: ['pageup'], description: 'Page up', group: 'Describe', handler: () => scrollBy(-((scroller.current?.clientHeight ?? 300) - 40)) },
    { keys: ['g'], description: 'Top', group: 'Describe', handler: () => scroller.current?.scrollTo({ top: 0 }) },
    { keys: ['G'], description: 'Bottom', group: 'Describe', handler: () => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }) },
    { keys: ['Y'], description: 'Copy text', group: 'Describe', handler: () => void copy() },
  ])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar>
        <ResourceTitle target={target} extra={
            <>
              <span className="ml-1 text-2xs text-fg-subtle">describe</span>
              <LiveBadge flash={flash} gone={live.gone} />
            </>
          } />
        <div className="ml-auto flex items-center gap-1">
          <Tip content="Refresh (R)">
            <Button size="icon" variant="ghost" onClick={() => res.reload()} aria-label="Refresh">
              <RotateCw className={cn(res.loading && 'animate-spin')} />
            </Button>
          </Tip>
          <Tip content="Copy (Shift Y)">
            <Button size="icon" variant="ghost" onClick={() => void copy()} aria-label="Copy">
              <Copy />
            </Button>
          </Tip>
        </div>
      </Toolbar>
      <div ref={scroller} className="min-h-0 flex-1 overflow-auto bg-bg">
        {res.error && !res.data ? (
          <ErrorState message={errorMessage(res.error)} onRetry={res.reload} />
        ) : !res.data ? (
          <Spinner />
        ) : (
          <div className="mono px-3 py-2 leading-[19px]">
            {lines.map((l, i) => (
              <DescribeLine key={i} line={l} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
