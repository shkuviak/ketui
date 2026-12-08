import { toast } from 'sonner'
import type { SelRef } from '@/store/tabs'
import { bulkSummary, type BulkResult } from './bulk'

function label(t: SelRef) {
  return `${t.kind.kind.toLowerCase()}/${t.name}`
}

/**
 * Summary toast of a bulk run, e.g. "Deleted 5 · 1 failed (forbidden: …)".
 * With failures it offers "Details", which expands the toast in place into the
 * per-item errors (and then stays until dismissed).
 */
export function showBulkToast(done: string, results: BulkResult<SelRef>[], opts: { suffix?: string; extra?: string } = {}) {
  const { suffix, extra } = opts
  const summary = bulkSummary(done, results, suffix)
  const failed = results.filter((r) => !r.ok)
  const ok = results.length - failed.length
  const show = failed.length === 0 ? toast.success : ok === 0 ? toast.error : toast.warning
  if (!failed.length) {
    show(summary, { description: extra, duration: 5000 })
    return
  }
  const details = (
    <div className="mt-0.5" data-testid="bulk-details">
      {extra && <div className="mb-1 font-sans">{extra}</div>}
      <ul className="max-h-48 space-y-0.5 overflow-y-auto">
        {failed.map((r) => (
          <li key={`${r.item.namespace}/${r.item.name}/${r.item.kind.kind}`} className="break-words">
            <span className="text-fg">{label(r.item)}</span>
            {r.item.namespace && <span className="text-fg-subtle"> ({r.item.namespace})</span>}: {r.error}
          </li>
        ))}
      </ul>
    </div>
  )
  const id = show(summary, {
    description: extra,
    duration: 15_000,
    action: {
      label: 'Details',
      onClick: (e) => {
        // Keep the toast: replace it with the expanded version.
        e.preventDefault()
        show(summary, { id, description: details, duration: Infinity, action: undefined })
      },
    },
  })
}
