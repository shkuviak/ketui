import { describe, expect, it } from 'vitest'
import { likelyKinds } from './usePrefetch'

const pod = { group: '', version: 'v1', kind: 'Pod' }
const hpa = { group: 'autoscaling', version: 'v2', kind: 'HorizontalPodAutoscaler' }
const cert = { group: 'cert-manager.io', version: 'v1', kind: 'Certificate' }
const visit = (context: string, kind: typeof pod) => ({ context, kind, namespaces: [], at: 0 })

describe('likelyKinds', () => {
  it('puts the kinds opened lately in the Context first, once each', () => {
    const visits = [visit('a', cert), visit('b', hpa), visit('a', pod), visit('a', cert)]
    expect(likelyKinds('a', visits, [pod, hpa])).toEqual([cert, pod, hpa])
  })
})
