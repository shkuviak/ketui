// Package diag records what the Backend is doing, for the diagnostics panel: its ongoing tasks and
// its last logs. Both live in memory only.
package diag

import "sync"

// subscribers are told that something changed, not what: they read the state again.
type subscribers struct {
	mu    sync.Mutex
	chans map[chan struct{}]struct{}
}

// Subscribe returns a channel that receives after a change. Changes made before it is read count as
// one.
func (s *subscribers) Subscribe() (changed <-chan struct{}, unsubscribe func()) {
	ch := make(chan struct{}, 1)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.chans == nil {
		s.chans = map[chan struct{}]struct{}{}
	}
	s.chans[ch] = struct{}{}
	return ch, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.chans, ch)
	}
}

func (s *subscribers) notify() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for ch := range s.chans {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}
