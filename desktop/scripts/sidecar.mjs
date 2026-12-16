// Builds the Go backend (`ketui`, with the web frontend embedded) as the Tauri sidecar:
// src-tauri/binaries/ketui-<target triple>[.exe]. Tauri runs it before `tauri dev` and
// `tauri build`; run it by hand with `pnpm sidecar`.
//
//   --skip-web   reuse web/dist instead of rebuilding the frontend
//
// The target is $TAURI_ENV_TARGET_TRIPLE (set by the Tauri CLI, e.g. with --target), else the
// host triple from `rustc -vV`. KETUI_VERSION stamps a release, like `task build VERSION=…`.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(desktop, '..')
const skipWeb = process.argv.includes('--skip-web')

function hostTriple() {
  const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
  const m = out.match(/^host:\s*(\S+)/m)
  if (!m) throw new Error('cannot read the host triple from `rustc -vV`')
  return m[1]
}

function goTarget(triple) {
  const arch = { x86_64: 'amd64', aarch64: 'arm64', i686: '386', armv7: 'arm' }[triple.split('-')[0]]
  const os = triple.includes('-apple-darwin') ? 'darwin'
    : triple.includes('-windows') ? 'windows'
    : triple.includes('-linux') ? 'linux'
    : undefined
  if (!arch || !os) throw new Error(`unsupported target triple ${triple}`)
  return { GOOS: os, GOARCH: arch }
}

function run(cmd, args, opts = {}) {
  console.log(`$ ${cmd} ${args.join(' ')}`)
  // pnpm is pnpm.cmd on Windows, which needs a shell; go needs none (and its -ldflags has spaces).
  execFileSync(cmd, args, { stdio: 'inherit', shell: cmd === 'pnpm' && process.platform === 'win32', ...opts })
}

const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple()
const { GOOS, GOARCH } = goTarget(triple)
// Unset (a plain `pnpm tauri build`): from git, like `task build` (cmd/version).
const version = process.env.KETUI_VERSION || gitVersion()

if (!skipWeb) {
  run('pnpm', ['install', '--frozen-lockfile'], { cwd: join(root, 'web') })
  run('pnpm', ['build'], { cwd: join(root, 'web'), env: { ...process.env, KETUI_VERSION: version } })
}

const outDir = join(desktop, 'src-tauri', 'binaries')
mkdirSync(outDir, { recursive: true })
const out = join(outDir, `ketui-${triple}${GOOS === 'windows' ? '.exe' : ''}`)
run('go', ['build', '-trimpath', '-ldflags', `-s -w -X ketui/internal/daemon.Version=${version}`, '-o', out, './cmd/ketui'], {
  cwd: root,
  env: { ...process.env, GOOS, GOARCH, CGO_ENABLED: '0' },
})
console.log(`sidecar: ${out}`)

function gitVersion() {
  try {
    return execFileSync('go', ['run', './cmd/version'], { cwd: root, encoding: 'utf8' }).trim() || 'dev'
  } catch {
    return 'dev'
  }
}
