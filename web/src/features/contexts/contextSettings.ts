import { toast } from 'sonner'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'

/** A Context's own settings; the ones left out don't change. */
export interface ContextPatch {
  protected?: boolean
  readOnly?: boolean
  accent?: string
}

/** Saves a Context's settings (config.yaml). WatchContexts then brings them back to every window. */
export async function updateContext(context: string, patch: ContextPatch): Promise<boolean> {
  try {
    await api().contexts.updateContext({ context, ...patch })
    return true
  } catch (e) {
    toast.error(`Could not change the settings of ${context}`, { description: errorMessage(e) })
    return false
  }
}

/** Sets which Contexts are Protected by name. Resolves with why it was refused, or ''. */
export async function setProtectPattern(pattern: string): Promise<string> {
  try {
    await api().contexts.setProtectPattern({ pattern })
    return ''
  } catch (e) {
    return errorMessage(e)
  }
}
