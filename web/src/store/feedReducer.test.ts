import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { StreamStatus_Code, WatchEventSchema, WatchEvent_Type } from '@/gen/ketui/v1/services_pb'
import { SummarySchema, type Summary } from '@/gen/ketui/v1/types_pb'
import { feedReduce, initialFeedState, type FeedState } from './feedReducer'

function s(uid: string, status = 'Running'): Summary {
  return create(SummarySchema, { ref: { context: 'c', name: uid, namespace: 'ns', uid, kind: { group: '', version: 'v1', kind: 'Pod' } }, status })
}
const ev = (type: WatchEvent_Type, ...summaries: Summary[]) => ({ type: 'event' as const, event: create(WatchEventSchema, { type, summaries }), now: 1000 })
// Items are keyed by `summaryKey` (`<context>|<uid>`); the fixtures all live in Context `c`.
const names = (st: FeedState) => [...st.items.keys()].map((k) => k.replace(/^c\|/, '')).sort()

describe('feedReduce', () => {
  it('builds the snapshot, then SYNCED marks it complete', () => {
    const st = initialFeedState()
    feedReduce(st, { type: 'stream-start' })
    expect(st.status).toBe('syncing')
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('a'), s('b')))
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('c')))
    expect(st.synced).toBe(false)
    expect(st.changed.size).toBe(0) // snapshot rows are not highlighted
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    expect(st.synced).toBe(true)
    expect(st.status).toBe('synced')
    expect(names(st)).toEqual(['a', 'b', 'c'])
  })

  it('applies live changes and marks them for highlighting', () => {
    const st = initialFeedState()
    feedReduce(st, { type: 'stream-start' })
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('a'), s('b')))
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    const v = st.version
    feedReduce(st, ev(WatchEvent_Type.MODIFIED, s('a', 'CrashLoopBackOff')))
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('d')))
    feedReduce(st, ev(WatchEvent_Type.DELETED, s('b')))
    expect(names(st)).toEqual(['a', 'd'])
    expect(st.items.get('c|a')?.status).toBe('CrashLoopBackOff')
    expect([...st.changed.keys()].sort()).toEqual(['c|a', 'c|d'])
    expect(st.version).toBeGreaterThan(v)
  })

  it('keeps the notices of the last STATUS, whatever its code, until the stream restarts', () => {
    const st = initialFeedState()
    const status = (notices: string[]) => ({ type: 'event' as const, event: create(WatchEventSchema, { type: WatchEvent_Type.STATUS, status: { code: StreamStatus_Code.OK, notices } }), now: 1000 })
    feedReduce(st, { type: 'stream-start' })
    feedReduce(st, status(['No permission to list A in ns']))
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    expect([st.status, st.notices]).toEqual(['synced', ['No permission to list A in ns']])
    feedReduce(st, status([]))
    expect(st.notices).toEqual([])
    feedReduce(st, status(['again']))
    feedReduce(st, { type: 'stream-start' })
    expect(st.notices).toEqual([])
  })

  it('on reconnect keeps old data until the new snapshot is SYNCED, then replaces it', () => {
    const st = initialFeedState()
    feedReduce(st, { type: 'stream-start' })
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('a'), s('b'), s('c')))
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    feedReduce(st, { type: 'dropped', message: 'stream reset' })
    expect(st.status).toBe('reconnecting')
    expect(names(st)).toEqual(['a', 'b', 'c'])

    feedReduce(st, { type: 'stream-start' })
    expect(st.status).toBe('reconnecting')
    // New snapshot: b is gone, e is new. Old data still displayed meanwhile.
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('a'), s('c'), s('e')))
    expect(names(st)).toEqual(['a', 'b', 'c'])
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    expect(names(st)).toEqual(['a', 'c', 'e'])
    expect(st.status).toBe('synced')
    expect(st.next).toBeNull()
  })

  it('handles stream status codes', () => {
    const st = initialFeedState()
    feedReduce(st, { type: 'stream-start' })
    const status = (code: StreamStatus_Code, message = '') => ({ type: 'event' as const, event: create(WatchEventSchema, { type: WatchEvent_Type.STATUS, status: { code, message } }), now: 0 })
    feedReduce(st, status(StreamStatus_Code.FORBIDDEN, 'pods is forbidden'))
    expect(st.status).toBe('forbidden')
    expect(st.message).toBe('pods is forbidden')
    feedReduce(st, status(StreamStatus_Code.AUTH_ERROR))
    expect(st.status).toBe('auth')
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    feedReduce(st, status(StreamStatus_Code.RECONNECTING))
    expect(st.status).toBe('reconnecting')
    feedReduce(st, status(StreamStatus_Code.OK))
    expect(st.status).toBe('synced')
    feedReduce(st, status(StreamStatus_Code.NOT_FOUND))
    expect(st.status).toBe('notfound')
  })

  it('a first stream that drops before SYNCED starts over cleanly', () => {
    const st = initialFeedState()
    feedReduce(st, { type: 'stream-start' })
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('a')))
    feedReduce(st, { type: 'dropped' })
    feedReduce(st, { type: 'stream-start' })
    // Partial items exist, so they're kept until a full snapshot replaces them.
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('b')))
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    expect(names(st)).toEqual(['b'])
  })

  it('a retry after a lasting error keeps the error until the stream answers', () => {
    const st = initialFeedState()
    feedReduce(st, { type: 'stream-start' })
    feedReduce(st, { type: 'error', status: 'forbidden', message: 'no' })
    feedReduce(st, { type: 'stream-start' })
    expect(st.status).toBe('forbidden')
    feedReduce(st, ev(WatchEvent_Type.ADDED, s('a')))
    feedReduce(st, ev(WatchEvent_Type.SYNCED))
    expect(st.status).toBe('synced')
  })
})
