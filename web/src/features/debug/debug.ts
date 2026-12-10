import { toast } from 'sonner'
import { recordAction } from '@/features/journal/record'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { refFromSel } from '@/features/actions/navigate'
import { isNode, POD } from '@/lib/k8s'
import { tabActions, type SelRef } from '@/store/tabs'

/** Debug images offered in the dialog (US-9.3); any other image can be typed. */
export const DEBUG_IMAGES = ['busybox:1.37', 'nicolaka/netshoot', 'alpine:3', 'ubuntu:24.04']

const IMAGE_KEY = 'ketui.debugImage'

/** The image used last, so the next debug session starts with it. */
export function lastDebugImage(): string {
  try {
    return localStorage.getItem(IMAGE_KEY) || DEBUG_IMAGES[0]
  } catch {
    return DEBUG_IMAGES[0]
  }
}

function rememberImage(image: string) {
  try {
    localStorage.setItem(IMAGE_KEY, image)
  } catch {
    /* ignore */
  }
}

export interface DebugOptions {
  image: string
  /** Pod: the container whose processes the debug container sees ('' = none). */
  targetContainer: string
  /** Node: where the throwaway pod is created. */
  namespace: string
  /** Node: run the pod privileged. */
  privileged: boolean
}

/**
 * Starts a debug container (US-9.3) and attaches a terminal to it. Starting can take a while
 * (image pull), so a loading toast shows meanwhile and turns into the error if it fails.
 */
export async function startDebug(tabId: string, target: SelRef, o: DebugOptions, confirmName: string): Promise<boolean> {
  const image = o.image.trim() || DEBUG_IMAGES[0]
  rememberImage(image)
  const of = `${target.kind.kind.toLowerCase()}/${target.name}`
  const id = toast.loading(`Starting a debug container for ${of}…`, { description: `${image} · pulling the image can take a minute` })
  try {
    const res = await api().debug.debug({
      ref: refFromSel(target),
      image,
      targetContainer: o.targetContainer,
      namespace: o.namespace,
      privileged: o.privileged,
      confirmName,
    })
    toast.dismiss(id)
    recordAction(target, `Started a debug container on {} (${image}${res.throwaway ? `, pod ${res.pod}` : ''})`, isNode(target.kind) ? `debug {} -it --image=${image}` : `debug {} -it --image=${image}${o.targetContainer ? ` --target=${o.targetContainer}` : ''}`)
    const pod: SelRef = isNode(target.kind) ? { context: target.context, uid: '', name: res.pod, namespace: res.namespace, kind: POD } : target
    tabActions.openDock(tabId, {
      type: 'exec',
      target: pod,
      opts: {
        container: res.container,
        // The Backend checks the protection of the attach session against the pod's name.
        confirm: confirmName ? res.pod : undefined,
        debug: { image, of, throwaway: res.throwaway },
      },
    })
    return true
  } catch (e) {
    toast.error(`Debug ${of} failed`, { id, description: errorMessage(e) })
    recordAction(target, 'Started a debug container on {}', `debug {} -it --image=${image}`, errorMessage(e))
    return false
  }
}
