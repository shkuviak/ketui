import { createContext } from 'react'
import type { MetricsView } from '@/store/metrics'

export interface TableMetrics {
  view: MetricsView
  nodes: boolean
}

/** The table's metrics, for its metric cells. */
export const MetricsCtx = createContext<TableMetrics | undefined>(undefined)
