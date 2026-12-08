import { Unplug } from 'lucide-react'
import { useCluster } from '@/store/cluster'

/** Full-screen overlay while the Backend is gone (US-13.3). Reconnects by itself. */
export function BackendOverlay() {
  const backend = useCluster((s) => s.backend)
  const err = useCluster((s) => s.backendError)
  if (backend !== 'down') return null
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-bg/70 backdrop-blur-[3px] animate-fade-in" role="alertdialog" aria-live="assertive">
      <div className="w-[380px] rounded-xl border border-border bg-bg-elevated p-5 text-center shadow-pop">
        <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-full bg-error/10 text-error">
          <Unplug className="size-5" />
        </div>
        <div className="text-[14px] font-semibold">Backend disconnected</div>
        <div className="mt-1 flex items-center justify-center gap-1.5 text-sm text-fg-muted">
          <span className="size-1.5 animate-pulse-soft rounded-full bg-warning" />
          reconnecting…
        </div>
        <div className="mt-3 text-xs text-fg-subtle">
          The local <span className="mono">ketui</span> process stopped. Run <span className="mono rounded bg-bg-muted px-1 text-fg-muted">ketui</span> again to restart it; this page
          reconnects automatically.
        </div>
        {err && <div className="mono mt-3 truncate text-2xs text-fg-subtle">{err}</div>}
      </div>
    </div>
  )
}
