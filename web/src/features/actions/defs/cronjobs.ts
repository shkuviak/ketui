import { api } from '@/api/client'
import { Capability } from '@/store/capabilities'
import { findSummaryInFeeds } from '@/store/feed'
import { tabActions } from '@/store/tabs'
import { selFromRef } from '../navigate'
import { askAndMutate, mutate, mutation, type Mutation } from '../mutation'
import type { ActionDef } from '../types'

/** CronJobs (user-specs US-7.11): run now. */
export const trigger: ActionDef = {
  id: 'trigger',
  keys: ['t'],
  label: 'Run now (create a Job)',
  mutating: true,
  needs: Capability.CRONJOB,
  run: ({ tab, target }) => void askAndMutate(tab.id, target, triggering(tab.id)),
}

/** `u` suspends a running CronJob and resumes a suspended one. */
export const suspend: ActionDef = {
  id: 'suspend',
  keys: ['u'],
  label: 'Suspend / resume',
  mutating: true,
  needs: Capability.CRONJOB,
  run: ({ tab, target, summary }) => void askAndMutate(tab.id, target, setSuspended((findSummaryInFeeds(target) ?? summary).fields['suspend'] !== 'true')),
}

/**
 * Run a CronJob now (US-7.11): no dialog (nothing is overwritten, the Job can be deleted). The toast
 * opens the new Job's logs.
 */
const triggering = (tabId: string) =>
  mutation({
    verb: 'Run',
    done: 'Started',
    name: (t) => t.name,
    send: (ref, confirmName) => api().cronJobs.trigger({ ref, confirmName }),
    outcome: (res, target) => {
      const job = selFromRef(res.job!)
      return {
        title: `Started job/${job.name}`,
        description: `From cronjob/${target.name}.`,
        action: { label: 'Logs', onClick: () => tabActions.openDock(tabId, { type: 'logs', target: job, opts: { container: '' } }) },
      }
    },
  })

/** Suspend / resume a CronJob (US-7.11), toggled with one key like cordon; the toast offers Undo. */
const setSuspended = (suspended: boolean): Mutation =>
  mutation({
    verb: suspended ? 'Suspend' : 'Resume',
    done: suspended ? 'Suspended' : 'Resumed',
    name: (t) => t.name,
    send: (ref, confirmName) => api().cronJobs.suspend({ ref, suspend: suspended, confirmName }),
    outcome: (res, target, confirmName) => ({
      description: !res.changed
        ? `It already was ${suspended ? 'suspended' : 'running on schedule'}.`
        : suspended
          ? 'No new Jobs are scheduled; running ones go on.'
          : 'Jobs are scheduled again.',
      action: res.changed ? { label: 'Undo', onClick: () => void mutate(setSuspended(!suspended), target, confirmName) } : undefined,
    }),
  })
