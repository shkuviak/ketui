import { useCallback, useState } from 'react'
import { ui } from '@/store/ui'

/** Submits a dialog once at a time; closes it unless the submit returns false (failed). */
export function useSubmit(fn: () => Promise<boolean> | void) {
  const [busy, setBusy] = useState(false)
  const submit = useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      const r = await fn()
      if (r !== false) ui.dialog(null)
    } finally {
      setBusy(false)
    }
  }, [busy, fn])
  return { busy, submit }
}
