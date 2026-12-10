import { useState } from 'react'
import { Bug } from 'lucide-react'
import { DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { ui, type Dialog as DialogState } from '@/store/ui'
import { useConfirmation } from '@/features/actions/confirmation'
import { IconBubble, Target } from '@/features/dialogs/parts'
import { DEBUG_IMAGES, lastDebugImage, startDebug } from '@/features/debug/debug'
import { isNode } from '@/lib/k8s'
import { Toggle } from '@/features/dialogs/form'

/**
 * Debug container (US-9.3): an ephemeral container in a Pod, sharing the processes of the
 * chosen container, or a throwaway pod on a Node with the host's namespaces and filesystem.
 * The dialog closes at once; a loading toast shows while the container starts.
 */
export function DebugDialog({ d }: { d: Extract<DialogState, { type: 'debug' }> }) {
  const c = useConfirmation({ targets: [d.target], verb: 'debug' })
  const node = isNode(d.target.kind)
  const [image, setImage] = useState(lastDebugImage)
  const [targetContainer, setTargetContainer] = useState(d.containers[0] ?? '')
  const [namespace, setNamespace] = useState(d.namespace)
  const [privileged, setPrivileged] = useState(false)
  const ok = image.trim() !== '' && (!node || namespace.trim() !== '') && c.satisfied
  const submit = () => {
    if (!ok) return
    ui.dialog(null)
    void startDebug(d.tabId, d.target, { image, targetContainer, namespace: namespace.trim(), privileged }, c.confirmNames[0])
  }
  const chip = (active: boolean) =>
    cn('mono flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs', active ? 'border-accent bg-accent-soft text-accent' : 'border-border-strong text-fg-muted hover:text-fg')
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <DialogHeader
        icon={<IconBubble><Bug /></IconBubble>}
        title={`Debug ${d.target.name}`}
        subtitle={
          node
            ? "Creates a pod on this Node with the host's processes and network, and its filesystem at /host. The pod is deleted when the session ends."
            : 'Adds an ephemeral container to the pod; the pod is not restarted. Ephemeral containers cannot be removed: it stops when you exit its shell.'
        }
      />
      <Target t={d.target} p={c.protection} />
      <div className="mx-4 mt-3 space-y-2.5 text-sm">
        <label className="block">
          <span className="mb-1 block text-xs text-fg-muted">Image</span>
          <Input data-autofocus={c.focusSubmit ? true : undefined} className="mono" value={image} onChange={(e) => setImage(e.target.value)} aria-label="Debug image" />
        </label>
        <div className="flex flex-wrap gap-1.5">
          {DEBUG_IMAGES.map((img) => (
            <button key={img} type="button" onClick={() => setImage(img)} className={chip(img === image.trim())}>
              {img}
            </button>
          ))}
        </div>
        {!node && d.containers.length > 0 && (
          <div>
            <span className="mb-1 block text-xs text-fg-muted">Share processes with</span>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Target container">
              {d.containers.map((c) => (
                <button key={c} type="button" role="radio" aria-checked={c === targetContainer} onClick={() => setTargetContainer(c)} className={chip(c === targetContainer)}>
                  {c}
                </button>
              ))}
              <button type="button" role="radio" aria-checked={targetContainer === ''} onClick={() => setTargetContainer('')} className={chip(targetContainer === '')}>
                none
              </button>
            </div>
          </div>
        )}
        {node && (
          <>
            <label className="flex items-center gap-2">
              Namespace
              <Input className="mono h-7 w-48" value={namespace} onChange={(e) => setNamespace(e.target.value)} aria-label="Debug pod namespace" />
            </label>
            <Toggle name="privileged" checked={privileged} onChange={setPrivileged} label="Privileged" hint="Full access to the host's devices and kernel (like kubectl's sysadmin profile)." />
          </>
        )}
      </div>
      {c.field}
      <DialogFooter hint={c.hint('↵ starts · Esc cancels')}>
        <Button type="button" variant="ghost" onClick={() => ui.dialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" disabled={!ok}>
          Debug
        </Button>
      </DialogFooter>
    </form>
  )
}
