package kube

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

// schedRun records in which order the requests of a scheduler are let go.
type schedRun struct {
	t     *testing.T
	s     *scheduler
	clock *fakeClock
	mu    sync.Mutex
	order []string
}

func newSchedRun(t *testing.T, qps float32, burst int) *schedRun {
	clock := newFakeClock()
	return &schedRun{t: t, s: newScheduler(clock, qps, burst), clock: clock}
}

func (r *schedRun) waiting() int {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	return len(r.s.waiting)
}

func (r *schedRun) sent() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.order)
}

// ask makes a request, and returns once it waits or was let go.
func (r *schedRun) ask(ctx context.Context, name string) {
	r.t.Helper()
	before := r.waiting() + r.sent()
	go func() {
		if r.s.Wait(ctx) == nil {
			r.mu.Lock()
			defer r.mu.Unlock()
			r.order = append(r.order, name)
		}
	}()
	eventually(r.t, "the request "+name, func() bool { return r.waiting()+r.sent() == before+1 })
}

func (r *schedRun) want(names ...string) {
	r.t.Helper()
	eventually(r.t, "the requests let go", func() bool { return r.sent() >= len(names) })
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.order) != len(names) {
		r.t.Fatalf("let go %v, want %v", r.order, names)
	}
	for i := range names {
		if r.order[i] != names[i] {
			r.t.Fatalf("let go %v, want %v", r.order, names)
		}
	}
}

func prio(p Priority) context.Context { return WithPriority(context.Background(), p) }

func TestSchedulerServesTheHighestPriorityFirst(t *testing.T) {
	r := newSchedRun(t, 2, 1)
	r.ask(prio(PriorityView), "first") // takes the only token
	r.want("first")
	r.ask(prio(PriorityBackground), "background")
	r.ask(prio(PriorityView), "view")
	r.ask(context.Background(), "user 1") // no priority: the user waits for it
	r.ask(prio(PriorityUser), "user 2")
	want := []string{"first"}
	for _, next := range []string{"user 1", "user 2", "view", "background"} {
		r.clock.Advance(510 * time.Millisecond)
		want = append(want, next)
		r.want(want...)
	}
}

func TestSchedulerHoldsTheBackgroundWhileTheUserWaits(t *testing.T) {
	r := newSchedRun(t, 20, 40)
	r.s.userRequestSent()
	r.ask(prio(PriorityBackground), "background")
	r.ask(prio(PriorityView), "view")
	r.clock.Advance(time.Second)
	r.want("view")
	r.s.userRequestAnswered()
	r.want("view") // another user request may follow
	r.clock.Advance(quietAfterUser)
	r.want("view", "background")
}

func TestSchedulerDoesNotHoldTheBackgroundForever(t *testing.T) {
	r := newSchedRun(t, 20, 40)
	r.s.userRequestSent() // never answered
	r.ask(prio(PriorityBackground), "held")
	r.clock.Advance(maxHold - time.Millisecond)
	r.want()
	r.clock.Advance(time.Millisecond)
	r.want("held")
	r.ask(prio(PriorityBackground), "next") // a request that hangs doesn't count any more
	r.want("held", "next")

	// A user who never stops asking doesn't either.
	r.s.userRequestSent()
	r.ask(prio(PriorityBackground), "last")
	for range 4 {
		r.clock.Advance(maxHold / 4)
		r.s.userRequestSent()
	}
	r.want("held", "next", "last")
}

func TestSchedulerFollowsAPriorityThatChanges(t *testing.T) {
	r := newSchedRun(t, 20, 40)
	r.s.userRequestSent()
	var mu sync.Mutex
	p := PriorityBackground
	r.ask(withPriorityFunc(context.Background(), func() Priority { mu.Lock(); defer mu.Unlock(); return p }), "opened")
	r.want()
	mu.Lock()
	p = PriorityView
	mu.Unlock()
	r.s.recheck()
	r.want("opened")
}

func TestSchedulerForgetsACancelledRequest(t *testing.T) {
	r := newSchedRun(t, 1, 1)
	r.ask(prio(PriorityUser), "first")
	r.want("first")
	ctx, cancel := context.WithCancel(context.Background())
	r.ask(ctx, "cancelled")
	cancel()
	eventually(t, "the cancelled request to leave", func() bool { return r.waiting() == 0 })
	r.ask(prio(PriorityUser), "second")
	r.clock.Advance(1100 * time.Millisecond)
	r.want("first", "second")
}

// Through a real client: a background list waits for the answer to a user's request.
func TestScheduledClientsHoldTheBackground(t *testing.T) {
	answer := make(chan struct{})
	var mu sync.Mutex
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.Path)
		mu.Unlock()
		if r.URL.Path == "/api/v1/pods" {
			<-answer
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"kind":"List","apiVersion":"v1","metadata":{},"items":[]}`))
	}))
	defer srv.Close()
	seen := func() int { mu.Lock(); defer mu.Unlock(); return len(paths) }

	cfg := &rest.Config{Host: srv.URL}
	newScheduler(realClock{}, 20, 40).schedule(cfg)
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var done sync.WaitGroup
	list := func(ctx context.Context, res string) {
		done.Add(1)
		go func() {
			defer done.Done()
			if _, err := dyn.Resource(gvrPods.GroupVersion().WithResource(res)).List(ctx, metav1.ListOptions{}); err != nil {
				t.Error(err)
			}
		}()
	}
	list(context.Background(), "pods")
	eventually(t, "the user's request", func() bool { return seen() == 1 })
	list(prio(PriorityBackground), "services")
	time.Sleep(3 * quietAfterUser)
	if n := seen(); n != 1 {
		t.Errorf("%d requests sent while the user waits", n)
	}
	close(answer)
	done.Wait()
	if n := seen(); n != 2 {
		t.Errorf("%d requests sent, want 2", n)
	}
}

// A kind loads in the background until a Pane needs it.
func TestInformerPriorityFollowsItsUse(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	cs := e.warm(t)
	key := informerKey{gvr: gvrServices}
	if p := cs.informer(key).priority(); p != PriorityBackground {
		t.Errorf("unused kind: priority %d", p)
	}
	cs.acquireKey(key)
	if p := cs.informer(key).priority(); p != PriorityView {
		t.Errorf("opened kind: priority %d", p)
	}
	if p := cs.informer(informerKey{gvr: gvrPods}).priority(); p != PriorityView {
		t.Errorf("pods: priority %d", p)
	}
}
