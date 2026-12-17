import { useEffect, useRef, useSyncExternalStore } from 'react'
import { KeyDispatcher, type Binding, type KeyEventLike } from './dispatcher'

export { LEVEL } from './dispatcher'

/** The app-wide dispatcher. */
export const keys = new KeyDispatcher()

let installed = false
export function installKeyListener(target: Window = window) {
  if (installed) return
  installed = true
  target.addEventListener(
    'keydown',
    (e) => {
      if (e.isComposing) return
      if (keys.handle(e)) {
        e.preventDefault()
        e.stopPropagation()
      }
    },
    { capture: true },
  )
}

/** Activates `scope` while mounted and `active` is true. */
export function useScope(scope: string, level: number, active = true, modal = false) {
  useEffect(() => {
    if (!active) return
    return keys.activate(scope, level, modal)
  }, [scope, level, active, modal])
}

export type BindingSpec = Omit<Binding, 'scope' | 'handler'> & { handler: (e: KeyEventLike) => boolean | void }

/**
 * Registers bindings for `scope`. Handlers always see the latest closure, so
 * callers don't need to memoise; the registration only changes when the set
 * of keys/descriptions changes.
 */
export function useKeys(scope: string, specs: Array<BindingSpec | false | null | undefined>) {
  const list = specs.filter(Boolean) as BindingSpec[]
  const ref = useRef(list)
  ref.current = list
  const sig = scope + '\n' + list.map((s) => `${s.keys.join(',')}|${s.description}|${s.group ?? ''}|${s.inInput ? 1 : 0}${s.inEditor ? 1 : 0}|${s.hidden ? 1 : 0}`).join('\n')
  useEffect(() => {
    const offs = ref.current.map((s, i) =>
      keys.register({
        ...s,
        scope,
        handler: (e) => ref.current[i]?.handler(e),
      }),
    )
    return () => offs.forEach((o) => o())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig])
}

let helpVersion = 0
keys.subscribe(() => {
  helpVersion++
})

/** Re-renders when registrations or active scopes change. */
export function useKeysVersion() {
  return useSyncExternalStore(
    (fn) => keys.subscribe(fn),
    () => helpVersion,
  )
}
