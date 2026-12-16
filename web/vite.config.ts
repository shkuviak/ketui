import { defineConfig } from 'vitest/config'
import { searchForWorkspaceRoot, type Plugin, type ProxyOptions } from 'vite'
import type { ClientRequest } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

const backendPort = 7787
const backend = `http://127.0.0.1:${backendPort}`

/**
 * The running Backend's session token, from its backend.json (the same directories as
 * internal/daemon.RuntimeDir). The dev proxy sends it: `serve --dev` accepts Vite's origin but,
 * like any request, still needs the token. Read on every request, so a restarted Backend's new
 * token is picked up.
 */
function backendToken(): string | undefined {
  const env = process.env
  const uid = process.getuid?.()
  const dirs = [
    env.KETUI_RUNTIME_DIR,
    env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, 'ketui'),
    join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ketui', 'run'),
    uid !== undefined ? join(tmpdir(), `ketui-${uid}`) : undefined,
  ]
  for (const dir of dirs) {
    if (!dir) continue
    try {
      const info = JSON.parse(readFileSync(join(dir, 'backend.json'), 'utf8')) as { port?: number; token?: string }
      if (info.port === backendPort && info.token) return info.token
    } catch {
      // not this directory
    }
  }
  return undefined
}

/** Adds the Backend's token to each proxied request and WebSocket upgrade. */
const withToken: Pick<ProxyOptions, 'configure'> = {
  configure(proxy) {
    const add = (req: ClientRequest) => {
      const t = backendToken()
      if (t) req.setHeader('Authorization', `Bearer ${t}`)
    }
    proxy.on('proxyReq', add)
    proxy.on('proxyReqWs', add)
  },
}

/**
 * Vite empties dist/ on build; keep dist/.gitkeep so `go build` (web/embed.go
 * embeds `all:dist`) works on fresh clones.
 */
function keepDist(): Plugin {
  let outDir = 'dist'
  return {
    name: 'ketui-keep-dist',
    apply: 'build',
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir)
    },
    closeBundle() {
      mkdirSync(outDir, { recursive: true })
      writeFileSync(join(outDir, '.gitkeep'), '')
    },
  }
}

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(process.env.KETUI_VERSION ?? 'dev') },
  plugins: [react(), tailwindcss(), keepDist()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    // The mock reads the Backend's contract cases (testdata/contract), outside web/.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), '../testdata/contract'] },
    proxy: {
      '/ketui.v1.': { target: backend, changeOrigin: false, ...withToken },
      '/ws': { target: backend, ws: true, changeOrigin: false, ...withToken },
    },
  },
  build: {
    chunkSizeWarningLimit: 4096,
  },
  worker: { format: 'es' },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
  },
})
