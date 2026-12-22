import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { api } from '@/api/client'
import { kindKey, toKindRef, type KindId } from '@/lib/k8s'
import { resolvedDark, useUi } from '@/store/ui'

function subscribeScheme(fn: () => void) {
  if (typeof matchMedia !== 'function') return () => {}
  const mq = matchMedia('(prefers-color-scheme: dark)')
  mq.addEventListener('change', fn)
  return () => mq.removeEventListener('change', fn)
}

/** True when the effective theme is dark (follows the OS when theme = system). */
export function useDark(): boolean {
  const theme = useUi((s) => s.theme)
  return useSyncExternalStore(subscribeScheme, () => resolvedDark(theme))
}

export function useMonacoTheme() {
  return useDark() ? 'ketui-dark' : 'ketui-light'
}

/** Small async loader with reload. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ loading: boolean; error: unknown; data: T | undefined }>({ loading: true, error: undefined, data: undefined })
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    let alive = true
    setState((s) => ({ ...s, loading: true, error: undefined }))
    fn().then(
      (data) => alive && setState({ loading: false, error: undefined, data }),
      (error: unknown) => alive && setState((s) => ({ loading: false, error, data: s.data })),
    )
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce])
  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { ...state, reload }
}

/**
 * The JSON schema of a kind, asked for once `wanted`: it can take seconds, so nothing else waits for
 * it. undefined = not here yet, '' = the cluster has none.
 */
export function useKindSchema(context: string, kind: KindId, wanted: boolean): string | undefined {
  const { data, error } = useAsync(
    async () => (wanted ? (await api().resources.getSchema({ context, kind: toKindRef(kind) })).jsonSchema : undefined),
    [context, kindKey(kind), wanted],
  )
  return error ? '' : data
}
