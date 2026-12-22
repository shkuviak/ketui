package kube

import (
	"context"
	"reflect"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"

	ketuiv1 "ketui/gen/ketui/v1"
)

// informerState reports whether an informer exists for key and whether it runs.
func informerState(cs *ctxState, key informerKey) (exists, running bool) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	ci := cs.informers[key]
	if ci == nil {
		return false, false
	}
	return true, ci.started && !ci.stopped
}

func refsOf(cs *ctxState, key informerKey) int {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if ci := cs.informers[key]; ci != nil {
		return ci.refs
	}
	return 0
}

func watchersOf(cs *ctxState) int {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return cs.watchers
}

func TestLifecycleEagerLazyIdleCold(t *testing.T) {
	clock := newFakeClock()
	e := newTestEnv(t, clock, Options{ContextIdle: 600, LazyKindIdle: 120, LazyKindDelayMs: 300},
		runningPod(om("a", "p", "p"), "n1"), widget(om("a", "w", "w1"), "True"))
	cs, _ := e.m.ctxState(testCtx)
	widgets := informerKey{gvr: gvrWidgets}

	if len(e.m.ActiveContexts()) != 0 {
		t.Fatal("context warm before any Watch")
	}

	// First Watch: the Context warms up and every core kind starts eagerly.
	podsCtx, cancelPods := context.WithCancel(context.Background())
	defer cancelPods()
	pods, err := e.m.Watch(podsCtx, kindWatch(testCtx, kindRefOf("", "Pod")))
	if err != nil {
		t.Fatal(err)
	}
	snapshot(t, pods)
	if got := e.m.ActiveContexts(); !reflect.DeepEqual(got, []string{testCtx}) {
		t.Fatalf("ActiveContexts = %v", got)
	}
	eventually(t, "events informer (small cluster)", func() bool { _, r := informerState(cs, informerKey{gvr: gvrEvents}); return r })
	eventually(t, "every core kind, and no other", func() bool {
		for _, b := range builtins {
			if _, running := informerState(cs, informerKey{gvr: b.gvr}); running != b.core {
				return false
			}
		}
		return true
	})
	eventually(t, "context READY", func() bool {
		return e.m.Contexts()[0].State == ketuiv1.ConnectionState_CONNECTION_STATE_READY
	})

	// A lazy kind starts LazyKindDelay after the Watch asks for it.
	wCtx, cancelW := context.WithCancel(context.Background())
	ws, err := e.m.Watch(wCtx, kindWatch(testCtx, kindRefOf("example.com", "Widget")))
	if err != nil {
		t.Fatal(err)
	}
	eventually(t, "widget lease", func() bool { return refsOf(cs, widgets) == 1 })
	clock.Advance(299 * time.Millisecond)
	if _, running := informerState(cs, widgets); running {
		t.Fatal("lazy informer started before the delay")
	}
	clock.Advance(time.Millisecond)
	if _, running := informerState(cs, widgets); !running {
		t.Fatal("lazy informer not started after the delay")
	}
	if got := uids(flat(snapshot(t, ws))); len(got) != 1 || got[0] != "w1" {
		t.Fatalf("widget snapshot %v", got)
	}

	// The lazy kind stops LazyKindIdle after its last Watch.
	cancelW()
	eventually(t, "widget lease released", func() bool { return refsOf(cs, widgets) == 0 })
	clock.Advance(119 * time.Second)
	if _, running := informerState(cs, widgets); !running {
		t.Fatal("lazy informer stopped too early")
	}
	clock.Advance(time.Second)
	if exists, _ := informerState(cs, widgets); exists {
		t.Fatal("lazy informer not stopped after LazyKindIdle")
	}

	// A lazy Watch that ends before the delay never starts its informer.
	wCtx2, cancelW2 := context.WithCancel(context.Background())
	if _, err := e.m.Watch(wCtx2, kindWatch(testCtx, kindRefOf("example.com", "Widget"))); err != nil {
		t.Fatal(err)
	}
	eventually(t, "widget lease", func() bool { return refsOf(cs, widgets) == 1 })
	cancelW2()
	eventually(t, "lease released", func() bool { exists, _ := informerState(cs, widgets); return !exists })
	clock.Advance(time.Second)
	if exists, _ := informerState(cs, widgets); exists {
		t.Fatal("lazy informer started for a Watch that already ended")
	}

	// The Context goes cold ContextIdle after its last Watch; a new Watch in between cancels that.
	cancelPods()
	eventually(t, "no watchers", func() bool { return watchersOf(cs) == 0 })
	clock.Advance(300 * time.Second)
	ctx3, cancel3 := context.WithCancel(context.Background())
	again, err := e.m.Watch(ctx3, kindWatch(testCtx, kindRefOf("", "Pod")))
	if err != nil {
		t.Fatal(err)
	}
	snapshot(t, again)
	clock.Advance(600 * time.Second)
	if len(e.m.ActiveContexts()) != 1 {
		t.Fatal("context went cold while watched")
	}
	cancel3()
	eventually(t, "no watchers", func() bool { return watchersOf(cs) == 0 })
	clock.Advance(599 * time.Second)
	if len(e.m.ActiveContexts()) != 1 {
		t.Fatal("context went cold too early")
	}
	clock.Advance(time.Second)
	if len(e.m.ActiveContexts()) != 0 {
		t.Fatal("context still warm after ContextIdle")
	}
	cs.mu.Lock()
	n := len(cs.informers)
	cs.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d informers left on a cold context", n)
	}
	if st := e.m.Contexts()[0].State; st != ketuiv1.ConnectionState_CONNECTION_STATE_UNSPECIFIED {
		t.Errorf("cold context state %v", st)
	}

	// And warms up again on the next Watch.
	ctx4, cancel4 := context.WithCancel(context.Background())
	defer cancel4()
	w4, err := e.m.Watch(ctx4, kindWatch(testCtx, kindRefOf("", "Pod")))
	if err != nil {
		t.Fatal(err)
	}
	if got := uids(flat(snapshot(t, w4))); len(got) != 1 {
		t.Fatalf("snapshot after re-warm %v", got)
	}
}

func TestLargeClusterEventsPerNamespace(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LargeClusterPods: 2, LazyKindDelayMs: 1},
		runningPod(om("a", "p1", "p1"), "n1"), runningPod(om("a", "p2", "p2"), "n1"), runningPod(om("b", "p3", "p3"), "n1"),
		event(om("a", "ea", "ea"), "Normal", "Pulled", corev1.ObjectReference{Kind: "Pod", Name: "p1", Namespace: "a", UID: "p1"}),
		event(om("b", "eb", "eb"), "Warning", "BackOff", corev1.ObjectReference{Kind: "Pod", Name: "p3", Namespace: "b", UID: "p3"}),
	)
	cs := e.warm(t)
	if !cs.isLarge() {
		t.Fatal("cluster should be large")
	}
	if exists, _ := informerState(cs, informerKey{gvr: gvrEvents}); exists {
		t.Fatal("large cluster must not watch events cluster-wide")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, kindWatch(testCtx, kindRefOf("", "Event"), "a"))
	if err != nil {
		t.Fatal(err)
	}
	if got := uids(flat(snapshot(t, ch))); !reflect.DeepEqual(got, []string{"ea"}) {
		t.Fatalf("events snapshot %v", got)
	}
	eventually(t, "a per-namespace events informer", func() bool {
		_, running := informerState(cs, informerKey{gvr: gvrEvents, ns: "a"})
		return running
	})
	rel, err := e.m.Watch(ctx, relWatch(&ketuiv1.ResourceRef{Kind: kindRefOf("", "Pod"), Namespace: "b", Name: "p3"}, relEvents))
	if err != nil {
		t.Fatal(err)
	}
	if got := uids(flat(snapshot(t, rel))); !reflect.DeepEqual(got, []string{"eb"}) {
		t.Fatalf("pod events %v", got)
	}
	if _, running := informerState(cs, informerKey{gvr: gvrEvents, ns: "b"}); !running {
		t.Fatal("no events informer for namespace b")
	}
}
