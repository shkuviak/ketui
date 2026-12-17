import { useMemo } from 'react'
import { Command } from 'cmdk'
import { ScrollText } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { HealthDot } from '@/components/HealthDot'
import { healthName } from '@/lib/k8s'
import { useFeed } from '@/store/feed'
import { tabActions } from '@/store/tabs'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { workloadPodsFeed } from '@/features/logs/workloadLogs'
import { IconBubble } from '@/features/dialogs/parts'

export function LogsPodDialog({ d }: { d: Extract<DialogState, { type: 'logs-pod' }> }) {
  const { key, make } = useMemo(() => workloadPodsFeed(d.target), [d.target])
  const feed = useFeed(key, make)
  const version = feed?.state.version
  const pods = useMemo(
    () => [...(feed?.state.items.values() ?? [])].sort((a, b) => (a.ref?.name ?? '').localeCompare(b.ref?.name ?? '')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feed, version],
  )
  const open = (pod?: string) => {
    tabActions.openDock(d.tabId, { type: 'logs', target: d.target, opts: { container: '', pod } }, { preview: true })
    ui.dialog(null)
  }
  return (
    <Command loop className="flex flex-col" label="Choose pod">
      <DialogHeader icon={<IconBubble><ScrollText /></IconBubble>} title={`Logs of ${d.target.name}`} subtitle="Pick one pod, or all pods interleaved." />
      <div className="mx-4 mt-1">
        <Command.Input data-autofocus placeholder="Filter pods…" className="h-8 w-full rounded-md border border-border-strong bg-bg px-2 text-sm outline-none focus:border-accent" />
      </div>
      <Command.List className="mx-2 mt-2 max-h-72 overflow-y-auto p-1">
        <Command.Item value="__all" onSelect={() => open(undefined)} className="flex h-8 items-center gap-2 rounded-md px-2 text-sm data-[selected=true]:bg-bg-muted">
          <span className="font-medium">All pods</span>
          <span className="text-xs text-fg-subtle">{pods.length} pods, interleaved</span>
        </Command.Item>
        {pods.map((s) => (
          <Command.Item key={s.ref?.uid} value={s.ref?.name ?? ''} onSelect={() => open(s.ref?.name)} className="flex h-8 items-center gap-2 rounded-md px-2 text-sm data-[selected=true]:bg-bg-muted">
            <HealthDot health={healthName(s.health)} />
            <span className="mono truncate">{s.ref?.name}</span>
            <span className="truncate text-xs text-fg-subtle">{s.status}</span>
          </Command.Item>
        ))}
      </Command.List>
      <DialogFooter hint="↑↓ choose · ↵ open">
        <span />
      </DialogFooter>
    </Command>
  )
}
