import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

const backend = 'http://127.0.0.1:7787'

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
    proxy: {
      '/ketui.v1.': { target: backend, changeOrigin: false },
      '/ws': { target: backend, ws: true, changeOrigin: false },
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
