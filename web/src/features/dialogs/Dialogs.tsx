import type { ComponentType } from 'react'
import { Dialog } from '@/components/ui/dialog'
import { resourceKey } from '@/lib/k8s'
import { ui, useUi, type Dialog as DialogState } from '@/store/ui'
import { BulkDialog } from '@/features/actions/BulkDialog'
import { ConfirmNameDialog } from '@/features/actions/ConfirmNameDialog'
import { DeleteDialog } from '@/features/actions/defs/DeleteDialog'
import { RestartDialog } from '@/features/actions/defs/RestartDialog'
import { RolloutDialog } from '@/features/actions/defs/RolloutDialog'
import { ScaleDialog } from '@/features/actions/defs/ScaleDialog'
import { RunCommandDialog } from '@/features/commands/RunCommandDialog'
import { DebugDialog } from '@/features/debug/DebugDialog'
import { LogsPodDialog } from '@/features/logs/LogsPodDialog'
import { DrainDialog } from '@/features/nodes/DrainDialog'
import { PortForwardDialog } from '@/features/portforward/PortForwardDialog'
import { ExecDialog } from '@/features/terminal/ExecDialog'

type DialogOf<T extends DialogState['type']> = Extract<DialogState, { type: T }>

interface DialogView<T extends DialogState['type']> {
  component: ComponentType<{ d: DialogOf<T> }>
  /** Identity of a dialog instance: a new one re-mounts, so local state resets. Default: its target. */
  key?: (d: DialogOf<T>) => string
  /** Shown near the top (pickers) instead of centred. */
  top?: boolean
}

/** Each dialog type's component; the component lives with the action that opens it. */
const DIALOG_VIEWS: { [T in DialogState['type']]: DialogView<T> } = {
  delete: { component: DeleteDialog },
  scale: { component: ScaleDialog },
  restart: { component: RestartDialog },
  rollout: { component: RolloutDialog },
  exec: { component: ExecDialog },
  'logs-pod': { component: LogsPodDialog, top: true },
  'confirm-name': { component: ConfirmNameDialog },
  bulk: { component: BulkDialog, key: (d) => `${d.action}:${d.targets.map((t) => resourceKey(t.sel)).join(',')}` },
  'port-forward': { component: PortForwardDialog },
  'run-command': { component: RunCommandDialog, key: (d) => `${d.command.id}:${d.targets.map(resourceKey).join(',')}` },
  drain: { component: DrainDialog, key: (d) => d.targets.map((t) => t.name).join(',') },
  debug: { component: DebugDialog },
}

function viewOf(d: DialogState): DialogView<DialogState['type']> {
  return DIALOG_VIEWS[d.type] as unknown as DialogView<DialogState['type']>
}

function dialogKey(d: DialogState | null): string {
  if (!d) return 'none'
  const v = viewOf(d)
  return `${d.type}:${v.key ? v.key(d) : 'target' in d ? resourceKey(d.target) : ''}`
}

function closeDialog(d: DialogState | null) {
  if (d?.type === 'confirm-name') d.onCancel()
  ui.dialog(null)
}

/** Renders the current action dialog (store/ui `dialog`). */
export function Dialogs() {
  const d = useUi((s) => s.dialog)
  const view = d ? viewOf(d) : undefined
  const C = view?.component
  return (
    <Dialog open={!!d} onOpenChange={(o) => !o && closeDialog(d)} scope="overlay:dialog" label={d ? `${d.type} dialog` : 'dialog'} top={view?.top}>
      <div key={dialogKey(d)} data-dialog={d?.type}>
        {d && C && <C d={d} />}
      </div>
    </Dialog>
  )
}
