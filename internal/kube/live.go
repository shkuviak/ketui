package kube

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	ketuiv1 "ketui/gen/ketui/v1"
)

// liveView is something computed from the cache and kept up to date for one viewer: a list, the members
// of a Relation, a graph, the Problems. It says what it reads and sends; live says when. Its methods are
// never called at the same time.
type liveView interface {
	// start leases what the view always reads, and says which changes concern it (live.follow). False: the view ends.
	start() bool
	// first sends the first content. It is called at each change until it reports having done so.
	first() bool
	// update sends what changed since the last call.
	update()
	// dropped tells the viewer why the Context is gone.
	dropped(why *ketuiv1.StreamStatus)
}

// live runs a liveView: it keeps the Context warm, groups changes, and releases everything at the end.
type live struct {
	m      *manager
	cs     *ctxState
	ctx    context.Context
	leases *leaseSet

	changed atomic.Bool   // since the content was last computed
	signal  chan struct{} // something changed
	atEnd   []func()
}

// newLive keeps the Context warm until run returns: run must be called.
func newLive(ctx context.Context, m *manager, cs *ctxState) (*live, error) {
	if err := cs.acquire(); err != nil {
		return nil, err
	}
	return &live{m: m, cs: cs, ctx: ctx, leases: newLeaseSet(cs), signal: make(chan struct{}, 1)}, nil
}

// poke says that the content may have changed.
func (l *live) poke() {
	l.changed.Store(true)
	notify(l.signal)
}

// follow pokes at each change of the Context that concerns the view. concerns must not block.
func (l *live) follow(concerns func(change) bool) {
	l.onEnd(l.cs.subscribe(func(c change) {
		if concerns(c) {
			l.poke()
		}
	}))
}

// every pokes periodically, for content that depends on the time.
func (l *live) every(d time.Duration) {
	var (
		mu    sync.Mutex
		timer Timer
		ended bool
		next  func()
	)
	next = func() {
		mu.Lock()
		defer mu.Unlock()
		if !ended {
			timer = l.m.clock.AfterFunc(d, func() { l.poke(); next() })
		}
	}
	next()
	l.onEnd(func() {
		mu.Lock()
		defer mu.Unlock()
		ended = true
		timer.Stop()
	})
}

// onEnd runs f when the view ends, before what was registered earlier.
func (l *live) onEnd(f func()) { l.atEnd = append(l.atEnd, f) }

// run serves the view until its viewer leaves or the Context is dropped. After the first content, changes
// are grouped for debounce.
func (l *live) run(v liveView, debounce time.Duration) {
	defer l.end()
	if !v.start() {
		return
	}
	first := func() bool {
		l.changed.Store(false)
		return v.first()
	}
	sent := first()
	due := make(chan struct{}, 1)
	var timer Timer
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	for l.ctx.Err() == nil {
		select {
		case <-l.ctx.Done():
		case <-l.cs.done:
			if why := l.cs.doneWhy; why != nil {
				v.dropped(why)
			}
			return
		case <-l.signal:
			if !sent {
				sent = first()
			} else if timer == nil {
				timer = l.m.clock.AfterFunc(debounce, func() { notify(due) })
			}
		case <-due:
			timer = nil
			if l.changed.Swap(false) {
				v.update()
			}
		}
	}
}

func (l *live) end() {
	for i := len(l.atEnd) - 1; i >= 0; i-- {
		l.atEnd[i]()
	}
	l.leases.releaseAll()
	l.cs.release()
}

// read computes content with eval, leases what it read, and returns what that content still lacks. An
// informer that finishes loading while eval runs may have been read too early, and would then count as
// loaded: eval runs again until none did.
func (l *live) read(eval func() reads) loadStage {
	for {
		before := l.cs.loads.Load()
		l.leases.setDynamic(eval())
		stage := l.leases.loading()
		if l.cs.loads.Load() == before {
			return stage
		}
	}
}

func notify(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}
