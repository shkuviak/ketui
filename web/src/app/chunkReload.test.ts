import { afterEach, describe, expect, it, vi } from 'vitest'
import { isChunkLoadError, reloadOnce } from './chunkReload'

describe('chunk reload', () => {
  afterEach(() => {
    sessionStorage.clear()
    vi.unstubAllGlobals()
  })

  it('recognises failed dynamic imports', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://x/assets/LogsPane-1.js'))).toBe(true)
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('boom'))).toBe(false)
  })

  it('reloads once, then not again within the guard interval', () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...location, reload })
    expect(reloadOnce()).toBe(true)
    expect(reloadOnce()).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
