import { useCallback, useEffect, useRef, useState } from 'react'
import { create } from '@bufbuild/protobuf'
import { WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import { feedKey, useFeedItem } from '@/store/feed'
import { kindKey, toKindRef } from '@/lib/k8s'
import type { SelRef } from '@/store/tabs'

/** Delay between a change in the cluster and the refetch: coalesces bursts (a rollout touches a pod many times). */
export const LIVE_DEBOUNCE_MS = 500

/**
 * Watches one resource through the watch of its kind in its namespace (shared with a Pane showing
 * that kind there). `rv` is its current resourceVersion; `gone` turns true once a resource seen
 * in the watch has left it (deleted).
 */
export function useLiveObject(target: SelRef | undefined): { rv: string | undefined; gone: boolean } {
  const context = target?.context ?? ''
  const key = target ? feedKey({ context, namespaces: target.namespace ? [target.namespace] : [], selector: { kind: kindKey(target.kind) } }) : null
  const make = useCallback(
    () =>
      create(WatchRequestSchema, {
        context,
        namespaces: target?.namespace ? [target.namespace] : [],
        selector: { case: 'kind', value: { kind: toKindRef(target?.kind ?? { group: '', version: 'v1', kind: 'Pod' }) } },
      }),
    // `make` is derived from `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  )
  const item = useFeedItem(key, make, target)
  const seen = useRef<string | null>(null)
  const id = `${key}|${target?.uid}`
  if (item && seen.current !== id) seen.current = id
  const gone = !item && seen.current === id
  return { rv: item?.resourceVersion, gone }
}

/**
 * Calls `reload` (debounced) when the live resourceVersion moves away from the one last loaded.
 * `loadedRv` undefined = nothing loaded yet (no reload).
 */
export function useReloadOnChange(liveRv: string | undefined, loadedRv: string | undefined, reload: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled || !liveRv || !loadedRv || liveRv === loadedRv) return
    const t = setTimeout(reload, LIVE_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [liveRv, loadedRv, reload, enabled])
}

/** "updated" marker: true for a moment after `version` changes (not on the first value). */
export function useFlash(version: string | undefined, ms = 1500): boolean {
  const [on, setOn] = useState(false)
  const prev = useRef(version)
  useEffect(() => {
    if (version === undefined || prev.current === version) return
    const first = prev.current === undefined
    prev.current = version
    if (first) return
    setOn(true)
    const t = setTimeout(() => setOn(false), ms)
    return () => clearTimeout(t)
  }, [version, ms])
  return on
}
