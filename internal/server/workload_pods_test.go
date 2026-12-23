package server

import (
	"context"
	"slices"
	"testing"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
)

func podsEvent(t ketuiv1.WatchEvent_Type, names ...string) *ketuiv1.WatchEvent {
	ev := &ketuiv1.WatchEvent{Type: t}
	for _, n := range names {
		ev.Summaries = append(ev.Summaries, &ketuiv1.Summary{Ref: &ketuiv1.ResourceRef{Namespace: "ns", Name: n}})
	}
	return ev
}

func TestPodsOfWorkload(t *testing.T) {
	const added, modified, deleted, synced = ketuiv1.WatchEvent_TYPE_ADDED, ketuiv1.WatchEvent_TYPE_MODIFIED, ketuiv1.WatchEvent_TYPE_DELETED, ketuiv1.WatchEvent_TYPE_SYNCED
	status := func(c ketuiv1.StreamStatus_Code) *ketuiv1.WatchEvent {
		return &ketuiv1.WatchEvent{Type: ketuiv1.WatchEvent_TYPE_STATUS, Status: &ketuiv1.StreamStatus{Code: c, Message: "no"}}
	}
	fm := &fakeManager{watchEvents: []*ketuiv1.WatchEvent{
		status(ketuiv1.StreamStatus_CODE_RECONNECTING), // waited out
		podsEvent(added, "a", "b"), podsEvent(modified, "a"), podsEvent(deleted, "b"), podsEvent(added, "c"),
		podsEvent(synced),
		podsEvent(added, "d"), podsEvent(deleted, "a"),
	}}
	s := &Server{opts: Options{Manager: fm}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	want := []podKey{{"ns", "a"}, {"ns", "c"}}

	if got, err := s.podsOf(ctx, deployRef("dev")); err != nil || !slices.Equal(got, want) {
		t.Errorf("podsOf = %v, %v; want %v", got, err, want)
	}
	got, events, err := s.followPodsOf(ctx, deployRef("dev"))
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("followPodsOf = %v, %v; want %v", got, err, want)
	}
	for _, want := range []podEvent{{podKey{"ns", "d"}, false}, {podKey{"ns", "a"}, true}} {
		if ev := <-events; ev != want {
			t.Errorf("event %v, want %v", ev, want)
		}
	}
	cancel()
	for range events { // it ends with its context
	}

	fm.watchEvents = []*ketuiv1.WatchEvent{podsEvent(added, "a"), status(ketuiv1.StreamStatus_CODE_FORBIDDEN)}
	if _, err := s.podsOf(context.Background(), deployRef("dev")); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Errorf("forbidden: %v", err)
	}
}
