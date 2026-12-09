import type { ExecConnection, ExecParams, ExecStatus } from './execSocket'

/**
 * Fake exec session for VITE_MOCK=1: a tiny local line-editing shell.
 * Pods whose name contains "crash" die after a few seconds, to exercise the
 * "session ended" path.
 */
export function openMockExec(p: ExecParams): ExecConnection {
  const enc = new TextEncoder()
  let onOpen: () => void = () => {}
  let onData: (b: Uint8Array) => void = () => {}
  let onStatus: (s: ExecStatus) => void = () => {}
  let onClose: (r: string) => void = () => {}
  let closed = false
  let line = ''
  const history: string[] = []
  let hIdx = 0
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const shell = p.attach ? 'sh' : p.command?.length ? p.command.join(' ') : 'bash'
  const container = p.container || 'app'
  const cwd = '/app'

  const out = (s: string) => {
    if (!closed) onData(enc.encode(s))
  }
  const prompt = () => out(`\x1b[1;32mroot@${p.pod}\x1b[0m:\x1b[1;34m${cwd}\x1b[0m# `)
  const end = (s: ExecStatus) => {
    if (closed) return
    onStatus(s)
    closed = true
    timers.forEach(clearTimeout)
    onClose('')
  }

  const env = [
    `HOSTNAME=${p.pod}`,
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'HOME=/root',
    'TERM=xterm-256color',
    `KUBERNETES_SERVICE_HOST=10.96.0.1`,
    'KUBERNETES_SERVICE_PORT=443',
    `POD_NAMESPACE=${p.namespace}`,
    `CONTAINER=${container}`,
  ]

  const run = (cmd: string) => {
    const [name, ...args] = cmd.trim().split(/\s+/)
    switch (name) {
      case '':
        break
      case 'ls':
        out('\x1b[1;34mbin\x1b[0m  \x1b[1;34mconfig\x1b[0m  \x1b[1;32mserver\x1b[0m  README.md  go.mod  \x1b[1;34mstatic\x1b[0m\r\n')
        break
      case 'pwd':
        out(cwd + '\r\n')
        break
      case 'whoami':
        out('root\r\n')
        break
      case 'hostname':
        out(p.pod + '\r\n')
        break
      case 'env':
        out(env.join('\r\n') + '\r\n')
        break
      case 'echo':
        out(args.join(' ') + '\r\n')
        break
      case 'cat':
        if (args[0] === '/etc/os-release') {
          out('PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\r\nNAME="Debian GNU/Linux"\r\nVERSION_ID="12"\r\nVERSION="12 (bookworm)"\r\nID=debian\r\n')
        } else if (args[0]) out(`cat: ${args[0]}: No such file or directory\r\n`)
        break
      case 'ps':
        out('  PID TTY          TIME CMD\r\n    1 ?        00:01:12 server\r\n   42 pts/0    00:00:00 ' + shell + '\r\n   57 pts/0    00:00:00 ps\r\n')
        break
      case 'date':
        out(new Date().toUTCString() + '\r\n')
        break
      case 'clear':
        out('\x1b[2J\x1b[H')
        break
      case 'help':
        out('mock shell — try: ls pwd env ps whoami hostname date echo cat /etc/os-release clear exit\r\n')
        break
      case 'exit':
        out('exit\r\n')
        end({ exitCode: Number(args[0] ?? 0) || 0 })
        return
      default:
        out(`${shell}: ${name}: command not found\r\n`)
    }
    prompt()
  }

  const redraw = () => {
    out('\r\x1b[K')
    prompt()
    out(line)
  }

  const handle = (data: string) => {
    if (closed) return
    // Arrow keys (history).
    if (data === '\x1b[A' || data === '\x1b[B') {
      if (!history.length) return
      hIdx = Math.max(0, Math.min(history.length, hIdx + (data === '\x1b[A' ? -1 : 1)))
      line = history[hIdx] ?? ''
      redraw()
      return
    }
    if (data.startsWith('\x1b')) return
    for (const ch of data) {
      if (ch === '\r') {
        out('\r\n')
        const cmd = line
        line = ''
        if (cmd.trim()) {
          history.push(cmd)
          hIdx = history.length
        }
        run(cmd)
        if (closed) return
      } else if (ch === '\x7f' || ch === '\b') {
        if (line.length) {
          line = line.slice(0, -1)
          out('\b \b')
        }
      } else if (ch === '\x03') {
        out('^C\r\n')
        line = ''
        prompt()
      } else if (ch === '\x0c') {
        out('\x1b[2J\x1b[H')
        redraw()
      } else if (ch === '\x04') {
        if (!line) {
          out('exit\r\n')
          end({ exitCode: 0 })
          return
        }
      } else if (ch >= ' ') {
        line += ch
        out(ch)
      }
    }
  }

  timers.push(
    setTimeout(() => {
      if (closed) return
      onOpen()
      out(`\x1b[2m# mock ${p.attach ? 'attach' : 'exec'} · ${p.context} · ${p.namespace}/${p.pod} · container ${container} · ${shell}\x1b[0m\r\n`)
      prompt()
      if (/crash/i.test(p.pod)) {
        timers.push(
          setTimeout(() => {
            out('\r\n\x1b[31mcommand terminated: container restarted\x1b[0m\r\n')
            end({ exitCode: 137, error: 'container "' + container + '" in pod "' + p.pod + '" is not running' })
          }, 4000),
        )
      }
    }, 150),
  )

  return {
    send: handle,
    resize: () => {},
    close: () => {
      if (closed) return
      closed = true
      timers.forEach(clearTimeout)
      onClose('')
    },
    onOpen: (cb) => {
      onOpen = cb
    },
    onData: (cb) => {
      onData = cb
    },
    onStatus: (cb) => {
      onStatus = cb
    },
    onClose: (cb) => {
      onClose = cb
    },
  }
}
