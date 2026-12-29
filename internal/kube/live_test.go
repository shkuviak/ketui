package kube

import (
	"context"
	"errors"
	"testing"
	"time"

	ketuiv1 "ketui/gen/ketui/v1"
)

// countingView reports each call of its live.
type countingView struct {
	*live
	ready bool
	calls chan string
}

func (v *countingView) start() bool {
	v.follow(func(change) bool { return true })
	v.onEnd(func() { v.calls <- "end" })
	return true
}
func (v *countingView) first() bool {
	ready := v.ready // before the call is announced: the test may then change it
	v.calls <- "first"
	return ready
}
func (v *countingView) update() { v.calls <- "update" }
func (v *countingView) dropped(why *ketuiv1.StreamStatus) {
	v.calls <- "dropped: " + why.GetMessage()
}

func (v *countingView) expect(t *testing.T, want string) {
	t.Helper()
	select {
	case got := <-v.calls:
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("no %q", want)
	}
}

func newCountingView(t *testing.T, ctx context.Context) (*countingView, *fakeClock) {
	t.Helper()
	clock := newFakeClock()
	e := newTestEnv(t, clock, Options{})
	cs, err := e.m.ctxState(testCtx)
	if err != nil {
		t.Fatal(err)
	}
	l, err := newLive(ctx, e.m, cs)
	if err != nil {
		t.Fatal(err)
	}
	return &countingView{live: l, calls: make(chan string, 100)}, clock
}

func quiet(t *testing.T, v *countingView) {
	t.Helper()
	select {
	case got := <-v.calls:
		t.Fatalf("unexpected %q", got)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestLiveGroupsChanges(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	v, clock := newCountingView(t, ctx)
	// Not subscribed to the cluster, which changes on its own while it loads.
	view := struct{ liveView }{v}
	started := make(chan struct{})
	go v.run(pokedOnly{view.liveView, v, started}, time.Second)
	<-started
	v.expect(t, "first")
	v.poke()
	v.expect(t, "first") // tried again, until it sent something
	v.ready = true
	v.poke()
	v.expect(t, "first")

	for range 5 {
		v.poke()
	}
	quiet(t, v)
	eventually(t, "one update", func() bool { clock.Advance(time.Second); return len(v.calls) > 0 })
	v.expect(t, "update")
	clock.Advance(time.Minute)
	quiet(t, v)

	cancel()
	v.expect(t, "end")
}

// pokedOnly is a view that only the test pokes.
type pokedOnly struct {
	liveView
	v       *countingView
	started chan struct{}
}

func (p pokedOnly) start() bool {
	p.v.onEnd(func() { p.v.calls <- "end" })
	close(p.started)
	return true
}

func TestLiveSaysWhyTheContextIsGone(t *testing.T) {
	v, _ := newCountingView(t, context.Background())
	v.ready = true
	go v.run(v, time.Second)
	v.expect(t, "first")
	v.m.Close()
	eventually(t, "dropped", func() bool { return len(v.calls) >= 2 })
	if got := <-v.calls; got == "dropped: " || got == "end" {
		t.Errorf("got %q, want a reason", got)
	}
	v.expect(t, "end")
	if _, err := newLive(context.Background(), v.m, v.cs); !errors.Is(err, ErrContextNotFound) {
		t.Errorf("a dropped Context can't be opened: %v", err)
	}
}

func TestLeaseStages(t *testing.T) {
	e := newTestEnv(t, newFakeClock(), Options{})
	cs, err := e.m.ctxState(testCtx)
	if err != nil {
		t.Fatal(err)
	}
	l := newLeaseSet(cs)
	defer l.releaseAll()
	key := func(ns string) informerKey { return informerKey{gvr: gvrWidgets, ns: ns} }
	set := func(k informerKey, st *ketuiv1.StreamStatus) { cs.informer(k).status = st }
	forbidden := &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_FORBIDDEN}

	// A key read twice counts as the most needed.
	l.setDynamic(reads{needs: []informerKey{key("a")}, named: []informerKey{key("a"), key("b")}, soft: []informerKey{key("b"), key("c")}})
	if got := l.loading(); got != loadingNeeds {
		t.Fatalf("loading %v, want what is needed", got)
	}
	set(key("a"), forbidden)
	if got := l.loading(); got != loadingNeeds || l.status() != forbidden {
		t.Fatalf("loading %v: a failure is not a result, and is the status (%v)", got, l.status())
	}
	cs.informer(key("a")).synced = true
	set(key("a"), nil)
	if got := l.loading(); got != loadingNamed {
		t.Fatalf("loading %v, want what is named", got)
	}
	set(key("b"), forbidden)
	if got := l.loading(); got != loadingSoft || l.status() != nil {
		t.Fatalf("loading %v, status %v: the rest may fail", got, l.status())
	}
	l.setDynamic(reads{needs: []informerKey{key("a")}})
	if !l.synced() || l.stageOf(key("c")) != loadingNeeds || cs.informer(key("c")) != nil {
		t.Error("what is no longer read is released")
	}
}

// What loads while it is read may have been read too early: the content is not complete, whatever its
// informers say afterwards.
func TestLiveReadsAgainWhatLoadedMeanwhile(t *testing.T) {
	v, _ := newCountingView(t, context.Background())
	defer v.end()
	key := informerKey{gvr: gvrWidgets, ns: "a"}
	loaded := func() bool { ci := v.cs.informer(key); return ci != nil && ci.isSynced() }
	saw := false
	eval := func() reads {
		if saw = loaded(); !saw {
			v.leases.setDynamic(reads{needs: []informerKey{key}})
			v.cs.informer(key).markSynced() // just after it was read
		}
		return reads{needs: []informerKey{key}}
	}
	if stage := v.read(eval); stage != allLoaded || !saw {
		t.Fatalf("stage %v, content read after the load: %v", stage, saw)
	}
}
