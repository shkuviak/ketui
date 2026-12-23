import type { BulkMutation } from '@/store/ui'
import type { BulkCopy, Mutation } from './mutation'
import { deletion, deletionCopy } from './defs/delete'
import { cordonCopy, setCordoned, uncordonCopy } from './defs/nodes'
import { restarting, restartingCopy } from './defs/restart'
import { scaleTo, scalingCopy } from './defs/scale'

/** The mutations a Selection can take: what BulkDialog shows, and what it runs once confirmed. */
export const BULK: Record<BulkMutation, { copy: BulkCopy; mutation: (input: { replicas: number }) => Mutation }> = {
  delete: { copy: deletionCopy, mutation: () => deletion },
  restart: { copy: restartingCopy, mutation: () => restarting },
  scale: { copy: scalingCopy, mutation: ({ replicas }) => scaleTo(replicas) },
  cordon: { copy: cordonCopy, mutation: () => setCordoned(true) },
  uncordon: { copy: uncordonCopy, mutation: () => setCordoned(false) },
}
