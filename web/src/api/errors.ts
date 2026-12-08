import { Code, ConnectError } from '@connectrpc/connect'

export function errorCode(e: unknown): Code | undefined {
  if (e instanceof ConnectError) return e.code
  return undefined
}

export function isAbort(e: unknown): boolean {
  if (e instanceof DOMException && e.name === 'AbortError') return true
  return e instanceof ConnectError && e.code === Code.Canceled
}

/** Human message, as close to what the cluster/Backend said as possible (US-7.5). */
export function errorMessage(e: unknown): string {
  if (e instanceof ConnectError) return e.rawMessage || e.message
  if (e instanceof Error) return e.message
  return String(e)
}

export function isConfirmationRequired(e: unknown): boolean {
  return e instanceof ConnectError && e.code === Code.FailedPrecondition && /confirmation/i.test(e.rawMessage)
}

/** Transport-level failure: the Backend itself is gone (not a cluster error). */
export function isBackendDown(e: unknown): boolean {
  if (e instanceof ConnectError) {
    if (e.code !== Code.Unavailable && e.code !== Code.Unknown && e.code !== Code.Internal) return false
    return /fetch|network|failed to|load failed|ECONNREFUSED|NetworkError|backend down|502|503|504/i.test(e.rawMessage)
  }
  return e instanceof TypeError
}

/** Exponential backoff, 0.5s up to 10s (technical-specs §8.3). */
export function backoffDelay(attempt: number): number {
  const base = Math.min(10_000, 500 * 2 ** attempt)
  return base * (0.8 + Math.random() * 0.4)
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    })
  })
}
