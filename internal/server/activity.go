package server

import (
	"net/http"
	"sync"
	"time"
)

// Activity tracks client activity for idle shutdown: the number of in-flight API requests
// (server streams and WebSockets stay in flight while open) and the time the last one ended.
type Activity struct {
	now  func() time.Time
	mu   sync.Mutex
	open int
	last time.Time
}

// NewActivity starts tracking; the start time counts as the last activity.
func NewActivity(now func() time.Time) *Activity {
	if now == nil {
		now = time.Now
	}
	return &Activity{now: now, last: now()}
}

// Begin marks a request as started; call the returned func when it ends.
func (a *Activity) Begin() func() {
	a.mu.Lock()
	a.open++
	a.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			a.open--
			a.last = a.now()
			a.mu.Unlock()
		})
	}
}

// Open returns the number of in-flight requests.
func (a *Activity) Open() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.open
}

// Idle reports whether no client is connected: nothing in flight and nothing ended within grace.
func (a *Activity) Idle(grace time.Duration) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.open == 0 && a.now().Sub(a.last) >= grace
}

// Track wraps a handler so that each request counts as activity.
func (a *Activity) Track(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		end := a.Begin()
		defer end()
		next.ServeHTTP(w, r)
	})
}
