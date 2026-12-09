import { afterEach, describe, expect, it, vi } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { WatchRequestSchema } from '@/gen/ketui/v1/services_pb'
import { WatchFeed } from './feed'

afterEach(() => vi.unstubAllGlobals())

describe('feed notifications', () => {
  it('feeds changed in one frame notify together, in one frame callback (one render for a fleet)', () => {
    const frames: Array<() => void> = []
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb))
    const feeds = ['a', 'b', 'c'].map((c) => new WatchFeed(c, create(WatchRequestSchema, { context: c })))
    const calls: string[] = []
    feeds.forEach((f) => f.subscribe(() => calls.push(f.key)))
    feeds.forEach((f) => f.dispatch({ type: 'stream-start' }))
    feeds[0].dispatch({ type: 'dropped' })
    expect(frames).toHaveLength(1)
    frames[0]()
    expect(calls).toEqual(['a', 'b', 'c'])
    feeds[1].dispatch({ type: 'dropped' })
    expect(frames).toHaveLength(2)
  })
})
