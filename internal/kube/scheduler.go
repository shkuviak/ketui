package kube

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"time"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/util/flowcontrol"

	"ketui/internal/diag"
)

const (
	// quietAfterUser is how long the background stays held after a PriorityUser request: one is
	// often followed by the next (a kind's lookup, then its rows).
	quietAfterUser = 100 * time.Millisecond
	// maxHold bounds how long the background is held, by one request that hangs or by many.
	maxHold = 3 * time.Second
)

// scheduler decides which request to a cluster goes next. It is the rate limiter of a Context's
// clients: a token bucket that serves the highest Priority first, then the oldest request.
// It never interrupts a request that was sent.
type scheduler struct {
	clock Clock
	qps   float64
	burst float64

	// tasks records the requests that wait, for the Context (nil = not recorded).
	tasks   *diag.Tasks
	context string

	mu       sync.Mutex
	tokens   float64
	refilled time.Time
	waiting  []*waitingRequest // oldest first
	timer    Timer             // the next dispatch, when only time is missing

	userRunning int       // PriorityUser requests without an answer yet
	userSent    time.Time // when the last one was sent
	quietUntil  time.Time
}

type waitingRequest struct {
	priority func() Priority
	since    time.Time
	granted  chan struct{}
}

var _ flowcontrol.RateLimiter = (*scheduler)(nil)

func newScheduler(clock Clock, qps float32, burst int) *scheduler {
	return &scheduler{clock: clock, qps: float64(qps), burst: float64(burst), tokens: float64(burst), refilled: clock.Now()}
}

// schedule makes every client built from the config go through the scheduler.
func (s *scheduler) schedule(cfg *rest.Config) {
	cfg.QPS, cfg.Burst, cfg.RateLimiter = float32(s.qps), int(s.burst), s
	cfg.Wrap(func(rt http.RoundTripper) http.RoundTripper { return &scheduledTransport{s: s, next: rt} })
}

// Wait returns once the request may be sent.
func (s *scheduler) Wait(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	w := &waitingRequest{priority: priorityFunc(ctx), granted: make(chan struct{})}
	s.mu.Lock()
	w.since = s.clock.Now()
	s.waiting = append(s.waiting, w)
	s.dispatchLocked()
	s.mu.Unlock()
	select {
	case <-w.granted:
		return nil
	default:
	}
	task := s.tasks.Begin(diag.Queued, s.context, "Request waiting for its turn", w.priority().String())
	defer task.End(nil)
	select {
	case <-w.granted:
		return nil
	case <-ctx.Done():
		s.giveUp(w)
		return ctx.Err()
	}
}

// giveUp forgets a request that isn't wanted any more, and takes its token back.
func (s *scheduler) giveUp(w *waitingRequest) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := slices.Index(s.waiting, w); i >= 0 {
		s.waiting = slices.Delete(s.waiting, i, i+1)
	} else {
		s.tokens = min(s.tokens+1, s.burst)
	}
	s.dispatchLocked()
}

// recheck looks at the waiting requests again: the priority of one has changed.
func (s *scheduler) recheck() {
	if s == nil { // fake clients have no scheduler
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dispatchLocked()
}

// dispatchLocked lets requests go while there are tokens, and plans the next look.
func (s *scheduler) dispatchLocked() {
	now := s.clock.Now()
	s.tokens = min(s.tokens+now.Sub(s.refilled).Seconds()*s.qps, s.burst)
	s.refilled = now
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	for len(s.waiting) > 0 {
		i, at := s.nextLocked(now)
		if at.After(now) {
			s.lookAgainLocked(at.Sub(now))
			return
		}
		if s.tokens < 1 {
			s.lookAgainLocked(time.Duration((1-s.tokens)/s.qps*float64(time.Second)) + time.Millisecond)
			return
		}
		w := s.waiting[i]
		s.waiting = slices.Delete(s.waiting, i, i+1)
		s.tokens--
		if w.priority() == PriorityUser {
			s.quietUntil = now.Add(quietAfterUser)
		}
		close(w.granted)
	}
}

func (s *scheduler) lookAgainLocked(d time.Duration) {
	s.timer = s.clock.AfterFunc(d, s.recheck)
}

// nextLocked is the request to send next, and when it may go.
func (s *scheduler) nextLocked(now time.Time) (next int, at time.Time) {
	held := s.heldUntilLocked()
	best := PriorityBackground + 1
	for i, w := range s.waiting {
		p := w.priority()
		if p == PriorityBackground {
			free := w.since.Add(maxHold)
			switch {
			case !now.Before(free):
				p = PriorityView // it has waited enough
			case now.Before(held):
				if best > PriorityBackground && (at.IsZero() || free.Before(at)) {
					next, at = i, free
					if held.Before(free) {
						at = held
					}
				}
				continue
			}
		}
		if p < best {
			best, next, at = p, i, now
		}
	}
	return next, at
}

// heldUntilLocked is when the background may go again.
func (s *scheduler) heldUntilLocked() time.Time {
	if hung := s.userSent.Add(maxHold); s.userRunning > 0 && hung.After(s.quietUntil) {
		return hung
	}
	return s.quietUntil
}

func (s *scheduler) userRequestSent() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.userRunning++
	s.userSent = s.clock.Now()
}

func (s *scheduler) userRequestAnswered() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.userRunning--
	s.quietUntil = s.clock.Now().Add(quietAfterUser)
	s.dispatchLocked()
}

// TryAccept, Accept, Stop and QPS complete flowcontrol.RateLimiter; requests only use Wait.
func (s *scheduler) TryAccept() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dispatchLocked()
	if len(s.waiting) > 0 || s.tokens < 1 {
		return false
	}
	s.tokens--
	return true
}

func (s *scheduler) Accept() { _ = s.Wait(context.Background()) }

func (s *scheduler) Stop() {}

func (s *scheduler) QPS() float32 { return float32(s.qps) }

// scheduledTransport tells the scheduler which PriorityUser requests are running. A request counts
// until its answer starts: a log or an exec session may then last for hours.
type scheduledTransport struct {
	s    *scheduler
	next http.RoundTripper
}

func (t *scheduledTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if priorityFunc(r.Context())() == PriorityUser {
		t.s.userRequestSent()
		defer t.s.userRequestAnswered()
	}
	return t.next.RoundTrip(r)
}

// WrappedRoundTripper lets client-go find the TLS settings under the wrapper.
func (t *scheduledTransport) WrappedRoundTripper() http.RoundTripper { return t.next }
