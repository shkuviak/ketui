import { toast } from 'sonner'
import { api } from '@/api/client'
import { errorMessage } from '@/api/errors'
import { Capability } from '@/store/capabilities'
import { findSummaryInFeeds } from '@/store/feed'
import { tabActions, type SelRef } from '@/store/tabs'
import { refFromSel, selFromRef } from '../navigate'
import { askConfirmName } from '../protection'
import type { ActionDef } from '../types'

/** CronJobs (user-specs US-7.11): run now. */
export const trigger: ActionDef = {
  id: 'trigger',
  keys: ['t'],
  label: 'Run now (create a Job)',
  mutating: true,
  needs: Capability.CRONJOB,
  run: ({ tab, target }) => void requestTrigger(tab.id, target),
}

/** `u` suspends a running CronJob and resumes a suspended one. */
export const suspend: ActionDef = {
  id: 'suspend',
  keys: ['u'],
  label: 'Suspend / resume',
  mutating: true,
  needs: Capability.CRONJOB,
  run: ({ tab, target, summary }) => void requestSuspend(tab.id, target, (findSummaryInFeeds(target) ?? summary).fields['suspend'] !== 'true'),
}

/**
 * Run a CronJob now (US-7.11): no dialog (nothing is overwritten, the Job can be deleted), except
 * the type-the-name confirmation in a Protected Context. The toast opens the new Job's logs.
 */
export async function requestTrigger(tabId: string, target: SelRef) {
  const confirmName = await askConfirmName(tabId, target, 'run')
  if (confirmName === null) return
  try {
    const res = await api().cronJobs.trigger({ ref: refFromSel(target), confirmName })
    const job = selFromRef(res.job!)
    toast.success(`Started job/${job.name}`, {
      description: `From cronjob/${target.name}.`,
      action: { label: 'Logs', onClick: () => tabActions.openDock(tabId, { type: 'logs', target: job, opts: { container: '' } }) },
    })
    return true
  } catch (e) {
    toast.error(`Run ${target.name} failed`, { description: errorMessage(e) })
    return false
  }
}

/** Suspend / resume a CronJob (US-7.11), toggled with one key like cordon; the toast offers Undo. */
export async function requestSuspend(tabId: string, target: SelRef, suspend: boolean) {
  const confirmName = await askConfirmName(tabId, target, suspend ? 'suspend' : 'resume')
  if (confirmName === null) return
  await doSuspend(target, suspend, confirmName)
}

export async function doSuspend(target: SelRef, suspend: boolean, confirmName: string) {
  try {
    const res = await api().cronJobs.suspend({ ref: refFromSel(target), suspend, confirmName })
    const description = !res.changed ? `It already was ${suspend ? 'suspended' : 'running on schedule'}.` : suspend ? 'No new Jobs are scheduled; running ones go on.' : 'Jobs are scheduled again.'
    toast.success(`${suspend ? 'Suspended' : 'Resumed'} ${target.name}`, {
      description,
      action: res.changed ? { label: 'Undo', onClick: () => void doSuspend(target, !suspend, confirmName) } : undefined,
    })
    return true
  } catch (e) {
    toast.error(`${suspend ? 'Suspend' : 'Resume'} ${target.name} failed`, { description: errorMessage(e) })
    return false
  }
}
