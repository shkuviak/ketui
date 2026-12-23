package server

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
)

// The pods of a workload, as the Linked Panes show them: through the Manager's `pods` Relation. The rest
// of the package doesn't read Watch events.

// podsTimeout: past it, the pods found so far are the answer.
const podsTimeout = 15 * time.Second

type podKey struct{ ns, name string }

// podEvent is a pod added to a workload, or deleted.
type podEvent struct {
	pod     podKey
	deleted bool
}

// podsOf lists the pods of a workload.
func (s *Server) podsOf(ctx context.Context, ref *ketuiv1.ResourceRef) ([]podKey, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pods, _, err := s.watchPodsOf(ctx, ref)
	return pods, err
}

// followPodsOf is podsOf, then the pods added and deleted since, until ctx is done.
func (s *Server) followPodsOf(ctx context.Context, ref *ketuiv1.ResourceRef) ([]podKey, <-chan podEvent, error) {
	ctx, cancel := context.WithCancel(ctx)
	pods, ch, err := s.watchPodsOf(ctx, ref)
	if err != nil {
		cancel()
		return nil, nil, err
	}
	return pods, forwardPodEvents(ctx, cancel, ch), nil
}

// watchPodsOf reads a `pods` Watch up to its first complete list. The rest is left in the channel.
func (s *Server) watchPodsOf(ctx context.Context, ref *ketuiv1.ResourceRef) ([]podKey, <-chan *ketuiv1.WatchEvent, error) {
	ch, err := s.opts.Manager.Watch(ctx, &ketuiv1.WatchRequest{
		Context:  ref.GetContext(),
		Selector: &ketuiv1.WatchRequest_Related{Related: &ketuiv1.RelatedSelector{From: ref, Relation: "pods"}},
	})
	if err != nil {
		return nil, nil, toConnect(err)
	}
	timeout := time.NewTimer(podsTimeout)
	defer timeout.Stop()
	var pods []podKey
	for {
		select {
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		case <-timeout.C:
			return pods, ch, nil
		case ev, ok := <-ch:
			if !ok || ev.GetType() == ketuiv1.WatchEvent_TYPE_SYNCED {
				return pods, ch, nil
			}
			if err := podsStatus(ev.GetStatus()); err != nil {
				return nil, nil, err
			}
			for _, e := range podEvents(ev) {
				known := slices.Index(pods, e.pod)
				switch {
				case e.deleted && known >= 0:
					pods = slices.Delete(pods, known, known+1)
				case !e.deleted && known < 0:
					pods = append(pods, e.pod)
				}
			}
		}
	}
}

// podEvents are the pods that a Watch event adds or deletes.
func podEvents(ev *ketuiv1.WatchEvent) []podEvent {
	var out []podEvent
	switch t := ev.GetType(); t {
	case ketuiv1.WatchEvent_TYPE_ADDED, ketuiv1.WatchEvent_TYPE_MODIFIED, ketuiv1.WatchEvent_TYPE_DELETED:
		for _, sm := range ev.GetSummaries() {
			out = append(out, podEvent{podKey{sm.GetRef().GetNamespace(), sm.GetRef().GetName()}, t == ketuiv1.WatchEvent_TYPE_DELETED})
		}
	}
	return out
}

// podsStatus is the error of a status that no waiting will change (nil = none).
func podsStatus(st *ketuiv1.StreamStatus) error {
	code := map[ketuiv1.StreamStatus_Code]connect.Code{
		ketuiv1.StreamStatus_CODE_FORBIDDEN:  connect.CodePermissionDenied,
		ketuiv1.StreamStatus_CODE_NOT_FOUND:  connect.CodeNotFound,
		ketuiv1.StreamStatus_CODE_AUTH_ERROR: connect.CodeUnauthenticated,
	}[st.GetCode()]
	if code == 0 {
		return nil
	}
	return connect.NewError(code, errors.New(st.GetMessage()))
}

// forwardPodEvents turns the rest of a `pods` Watch into pod additions and deletions.
func forwardPodEvents(ctx context.Context, cancel context.CancelFunc, ch <-chan *ketuiv1.WatchEvent) <-chan podEvent {
	out := make(chan podEvent)
	go func() {
		defer cancel()
		defer close(out)
		for ev := range ch {
			for _, e := range podEvents(ev) {
				select {
				case out <- e:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return out
}

func mergePodEvents(ctx context.Context, chans []<-chan podEvent) <-chan podEvent {
	switch len(chans) {
	case 0:
		return nil
	case 1:
		return chans[0]
	}
	out := make(chan podEvent)
	var wg sync.WaitGroup
	for _, ch := range chans {
		wg.Add(1)
		go func(ch <-chan podEvent) {
			defer wg.Done()
			for ev := range ch {
				select {
				case out <- ev:
				case <-ctx.Done():
					return
				}
			}
		}(ch)
	}
	go func() {
		wg.Wait()
		close(out)
	}()
	return out
}
