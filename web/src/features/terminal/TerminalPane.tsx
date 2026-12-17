import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { Bug, RotateCcw, SquareTerminal, X } from 'lucide-react'
import { dockScope, type DockPaneProps } from '@/features/dock/types'
import { useProtection } from '@/features/actions/protection'
import { PaneToolbar, StatusDot, ToolbarButton, ToolbarSep } from '@/features/logs/toolbar'
import { LEVEL, useKeys, useScope } from '@/keys/keys'
import { tabActions } from '@/store/tabs'
import { resolvedDark, useUi } from '@/store/ui'
import { Kbd } from '@/components/ui/kbd'
import type { ExecConnection, ExecParams, ExecStatus } from './execSocket'
import { openExec } from './openExec'
import { checkExec } from './preflight'
import { xtermThemeFromCss } from './theme'

type ConnState = 'connecting' | 'open' | 'ended'

function endLine(s: ExecStatus | null, reason: string): string {
  // exitCode -1 = the Backend refused or failed the session (read-only, confirmation required, …).
  if (s?.exitCode === -1) return `\r\n\x1b[31m[session failed: ${s.error || reason || 'error'}]\x1b[0m\r\n`
  const parts: string[] = []
  if (s?.exitCode !== undefined) parts.push(`exit code ${s.exitCode}`)
  if (s?.error) parts.push(s.error)
  else if (reason) parts.push(reason)
  return `\r\n\x1b[2m[session ended${parts.length ? ': ' + parts.join(' · ') : ''}]\x1b[0m\r\n`
}

export default function TerminalPane({ tab, pane, focused, visible, onClose }: DockPaneProps<'exec' | 'debug'>) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const connRef = useRef<ExecConnection | null>(null)
  const [state, setState] = useState<ConnState>('connecting')
  const [endInfo, setEndInfo] = useState('')
  const [nonce, setNonce] = useState(0)
  const theme = useUi((s) => s.theme)
  const protection = useProtection(pane.target.context)
  const scope = dockScope(pane)

  // A debug pane attaches to its debug container; a shell execs its command.
  const debug = pane.type === 'debug' ? pane.opts.debug : undefined
  const command = pane.type === 'exec' ? pane.opts.command : undefined
  const params: ExecParams = {
    context: pane.target.context,
    namespace: pane.target.namespace,
    pod: pane.target.name,
    container: pane.opts.container,
    command,
    confirm: pane.opts.confirm,
    attach: !!debug,
  }
  const paramsRef = useRef(params)
  paramsRef.current = params
  const debugRef = useRef(debug)
  debugRef.current = debug
  const targetRef = useRef(pane.target)
  targetRef.current = pane.target

  // ---------- terminal instance (lives as long as the pane) ----------
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const term = new Terminal({
      fontFamily: "'JetBrains Mono Variable', ui-monospace, Menlo, monospace",
      fontSize: 12.5,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 10_000,
      allowProposedApi: false,
      theme: xtermThemeFromCss(resolvedDark(useUi.getState().theme)),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    termRef.current = term
    fitRef.current = fit

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const mod = e.ctrlKey || e.metaKey
      // App shortcuts: Command Bar and Alt-combos (tab switching, Alt+Q) belong to the app.
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') return false
      if (e.altKey) return false
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
        const sel = term.getSelection()
        if (sel) void navigator.clipboard?.writeText(sel)
        e.preventDefault()
        return false
      }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') {
        void navigator.clipboard?.readText().then((t) => t && term.paste(t))
        e.preventDefault()
        return false
      }
      return true
    })
    const dataSub = term.onData((d) => connRef.current?.send(d))
    const resizeSub = term.onResize(({ cols, rows }) => connRef.current?.resize(cols, rows))
    const onFocus = () => tabActions.focus(tab.id, 'dock')
    term.textarea?.addEventListener('focus', onFocus)

    const ro = new ResizeObserver(() => {
      if (host.clientWidth > 0 && host.clientHeight > 0) {
        try {
          fit.fit()
        } catch {
          /* not yet laid out */
        }
      }
    })
    ro.observe(host)
    return () => {
      ro.disconnect()
      term.textarea?.removeEventListener('focus', onFocus)
      dataSub.dispose()
      resizeSub.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [tab.id])

  // ---------- connection (re-created on Reconnect) ----------
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    if (nonce > 0) term.write('\r\n\x1b[2m[reconnecting…]\x1b[0m\r\n')
    setState('connecting')
    setEndInfo('')
    let conn: ExecConnection | null = null
    let done = false
    const ac = new AbortController()
    const refuse = (reason: string) => {
      done = true
      term.write(`\r\n\x1b[31m[cannot open shell: ${reason}]\x1b[0m\r\n`)
      setEndInfo(reason)
      setState('ended')
    }
    const p = paramsRef.current
    const connect = () => {
      const c = openExec(p)
      conn = c
      connRef.current = c
      let status: ExecStatus | null = null
      c.onOpen(() => {
        setState('open')
        c.resize(term.cols, term.rows)
        // Attaching joins a shell that already printed its prompt (as `kubectl debug` says).
        if (p.attach) term.write("\x1b[2mIf you don't see a command prompt, try pressing Enter.\x1b[0m\r\n")
      })
      c.onData((b) => term.write(b))
      c.onStatus((s) => {
        status = s
      })
      c.onClose((reason) => {
        if (done) return
        done = true
        term.write(endLine(status, reason))
        if (debugRef.current?.throwaway) term.write('\x1b[2m[debug pod deleted]\x1b[0m\r\n')
        setEndInfo(status?.error ?? (status?.exitCode !== undefined && status.exitCode !== -1 ? `exit ${status.exitCode}` : reason))
        setState('ended')
        if (connRef.current === c) connRef.current = null
      })
    }
    // A debug container was just started by DebugService, which checked everything: attach now.
    if (p.attach) connect()
    // Pre-flight (CheckExec) before the WebSocket connects: refusals show their reason here.
    else
      void checkExec({ ...targetRef.current }, p.container ?? '', ac.signal).then((res) => {
        if (done) return
        if (!res.allowed) return refuse(res.reason || 'exec is not allowed')
        if (res.needsConfirmation && p.confirm !== p.pod) return refuse('confirmation required (protected Context)')
        connect()
      })
    return () => {
      done = true
      ac.abort()
      if (conn) {
        conn.close()
        if (connRef.current === conn) connRef.current = null
      }
    }
  }, [nonce])

  // ---------- theme ----------
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    // Wait a frame so the `dark` class / CSS variables have been applied.
    const id = requestAnimationFrame(() => {
      term.options.theme = xtermThemeFromCss(resolvedDark(theme))
    })
    return () => cancelAnimationFrame(id)
  }, [theme])

  // ---------- focus & visibility ----------
  useEffect(() => {
    if (!visible) return
    const id = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit()
      } catch {
        /* ignore */
      }
      if (focused) termRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [focused, visible])

  const reconnect = () => setNonce((n) => n + 1)

  useScope(scope, LEVEL.panel, focused && visible)
  useKeys(scope, [
    {
      keys: ['alt+q'],
      description: 'Leave terminal (focus Primary Pane)',
      group: 'Terminal',
      inEditor: true,
      handler: () => {
        termRef.current?.blur()
        tabActions.focus(tab.id, 'primary')
      },
    },
    {
      keys: ['alt+r'],
      description: 'Reconnect session',
      group: 'Terminal',
      inEditor: true,
      handler: () => {
        if (state === 'ended' && !debug?.throwaway) reconnect()
        else return false
      },
    },
  ])

  const tone = state === 'open' ? 'ok' : state === 'connecting' ? 'progressing' : 'muted'
  const label = state === 'open' ? 'connected' : state === 'connecting' ? 'connecting' : 'session ended'
  const cmd = debug ? debug.image : command?.length ? command.join(' ') : 'default shell'
  // A throwaway debug pod is gone once its session ends: there is nothing to reconnect to.
  const canReconnect = state === 'ended' && !debug?.throwaway

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <PaneToolbar>
        {debug ? <Bug className="size-3.5 text-fg-subtle" /> : <SquareTerminal className="size-3.5 text-fg-subtle" />}
        {debug && <span className="text-fg-muted">debug</span>}
        <span className="mono truncate text-fg" data-testid="terminal-target">{debug ? debug.of : pane.target.name}</span>
        <span className="text-fg-subtle">/</span>
        <span className="mono text-fg-muted">{pane.opts.container || 'default container'}</span>
        <ToolbarSep />
        <span className="mono truncate text-fg-subtle">{cmd}</span>
        {debug?.throwaway && (
          <span className="rounded bg-bg-muted px-1.5 text-2xs text-fg-muted" title={`Pod ${pane.target.namespace}/${pane.target.name}, deleted when the session ends`}>
            throwaway pod
          </span>
        )}
        {protection.protected && <span className="rounded bg-protected-soft px-1.5 text-2xs font-medium text-protected">protected</span>}
        <div className="ml-auto flex items-center gap-2">
          {state === 'ended' && endInfo && (
            <span className="max-w-[32ch] truncate text-fg-subtle" title={endInfo}>
              {endInfo}
            </span>
          )}
          <StatusDot tone={tone} label={label} pulse={state === 'connecting'} />
          <ToolbarSep />
          <span className="hidden items-center gap-1 text-2xs text-fg-subtle lg:flex">
            <Kbd>Alt</Kbd>
            <Kbd>Q</Kbd> leave
          </span>
          <ToolbarButton onClick={reconnect} disabled={!canReconnect} tip={debug?.throwaway ? 'The debug pod is deleted when the session ends' : 'Reconnect (Alt+R)'}>
            <RotateCcw /> Reconnect
          </ToolbarButton>
          <ToolbarButton onClick={onClose} tip="Close and end the session">
            <X />
          </ToolbarButton>
        </div>
      </PaneToolbar>
      <div className="relative min-h-0 flex-1 bg-[var(--bg)] px-2 pt-1.5">
        <div ref={hostRef} className="h-full w-full" onMouseDown={() => tabActions.focus(tab.id, 'dock')} />
      </div>
    </div>
  )
}
