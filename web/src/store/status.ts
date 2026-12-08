import { create } from 'zustand'
import type { FeedStatus } from './feedReducer'

export interface PaneStatusInfo {
  status: FeedStatus
  message: string
  shown: number
  total: number
}

/** Primary Pane stream status per Tab, for the status bar. */
export const usePaneStatus = create<Record<string, PaneStatusInfo | undefined>>(() => ({}))

export function setPaneStatus(tabId: string, info: PaneStatusInfo) {
  const cur = usePaneStatus.getState()[tabId]
  if (cur && cur.status === info.status && cur.message === info.message && cur.shown === info.shown && cur.total === info.total) return
  usePaneStatus.setState({ [tabId]: info })
}
