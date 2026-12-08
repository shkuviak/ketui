/**
 * Recovery from failed lazy-chunk loads: a tab opened before the Backend was upgraded asks for
 * chunk names that no longer exist (the Backend answers 404). Reloading picks up the new
 * index.html; a sessionStorage timestamp keeps a persistent failure from reload-looping.
 */
const KEY = 'ketui:chunk-reload-at'
const MIN_INTERVAL_MS = 30_000

export function isChunkLoadError(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e)
  return /dynamically imported module|Importing a module script failed|Unable to preload CSS|ChunkLoadError/i.test(msg)
}

/** Reloads the page unless it already did so recently. Returns whether it reloads. */
export function reloadOnce(): boolean {
  try {
    const last = Number(sessionStorage.getItem(KEY) ?? 0)
    if (Date.now() - last < MIN_INTERVAL_MS) return false
    sessionStorage.setItem(KEY, String(Date.now()))
  } catch {
    return false // no sessionStorage: never auto-reload (can't guard against loops)
  }
  location.reload()
  return true
}

/** Installs the global handlers (call once at boot). */
export function installChunkReload() {
  // Vite's preload helper fires this when a dynamic import or its CSS fails. Not prevented: the
  // import still rejects, so React.lazy's error boundary shows "Failed to load" meanwhile.
  window.addEventListener('vite:preloadError', () => {
    reloadOnce()
  })
  window.addEventListener('unhandledrejection', (e) => {
    if (isChunkLoadError(e.reason)) reloadOnce()
  })
}
