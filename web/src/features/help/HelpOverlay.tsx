import { useMemo, useState } from 'react'
import { Dialog } from '@/components/ui/dialog'
import { Combo } from '@/components/ui/kbd'
import { keys, useKeysVersion } from '@/keys/keys'
import { ui, useUi } from '@/store/ui'
import { fuzzyScore } from '@/lib/fuzzy'
import { versionLabel } from '@/lib/version'
import { useCluster } from '@/store/cluster'
import { isMock } from '@/api/client'

const GROUP_ORDER = ['Global', 'Tabs', 'Tab', 'Edit layout', 'Columns', 'Layout', 'Navigation', 'Pane', 'Selection', 'Actions', 'Dock', 'Logs', 'Terminal', 'Graph', 'Editor', 'YAML', 'Describe', 'Edit', 'General']

/** `?`: generated from the registered bindings of the active scopes (technical-specs §8.5). */
export function HelpOverlay() {
  const open = useUi((s) => s.overlay?.type === 'help')
  useKeysVersion()
  const [q, setQ] = useState('')
  const backendVersion = useCluster((s) => s.backendVersion)
  // Snapshot of the scopes active underneath the overlay.
  const entries = open ? keys.helpEntries('overlay:help') : []
  const groups = useMemo(() => {
    const m = new Map<string, typeof entries>()
    for (const e of entries) {
      if (q && fuzzyScore(q, e.description) < 0 && !e.keys.some((k) => k === q)) continue
      if (!m.has(e.group)) m.set(e.group, [])
      m.get(e.group)!.push(e)
    }
    return [...m.entries()].sort((a, b) => (GROUP_ORDER.indexOf(a[0]) + 1 || 99) - (GROUP_ORDER.indexOf(b[0]) + 1 || 99))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, entries.length])

  return (
    <Dialog open={open} onOpenChange={(o) => !o && (ui.close(), setQ(''))} scope="overlay:help" top label="Keyboard shortcuts" className="w-[min(860px,calc(100vw-32px))]">
      <div className="flex items-center gap-3 border-b border-border px-4">
        <div className="text-[13.5px] font-semibold">Keyboard shortcuts</div>
        <span className="text-xs text-fg-subtle">for the current focus</span>
        <div className="flex-1" />
        <input data-autofocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" className="h-11 w-48 bg-transparent text-sm outline-none placeholder:text-fg-subtle" />
      </div>
      <div className="max-h-[70vh] columns-1 gap-6 overflow-y-auto px-4 py-3 sm:columns-2 lg:columns-3">
        {groups.map(([group, list]) => (
          <div key={group} className="mb-4 break-inside-avoid">
            <div className="mb-1.5 text-2xs font-medium tracking-wide text-fg-subtle uppercase">{group}</div>
            <div className="space-y-0.5">
              {list.map((e, i) => (
                <div key={i} className="flex items-center justify-between gap-3 py-0.5 text-sm">
                  <span className="truncate text-fg-muted">{e.description}</span>
                  <span className="flex shrink-0 items-center gap-1">
                    {e.keys.slice(0, 2).map((k, j) => (
                      <Combo key={j} combo={k} />
                    ))}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="flex items-center border-t border-border px-4 py-2 text-xs text-fg-subtle" data-testid="help-version">
        <span className="mono select-text">{versionLabel(__APP_VERSION__, backendVersion, isMock)}</span>
      </div>
    </Dialog>
  )
}
