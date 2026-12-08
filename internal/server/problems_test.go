package server

import (
	"context"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

func TestWatchProblemsForwards(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.mgr.problems = []*ketuiv1.Problem{{Severity: ketuiv1.Health_HEALTH_ERROR, Reason: "CrashLoopBackOff", Count: 1}}
	c := resClient(h)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.WatchProblems(ctx, connect.NewRequest(&ketuiv1.WatchProblemsRequest{Context: "dev", Namespaces: []string{"a"}}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() {
		t.Fatalf("no message: %v", stream.Err())
	}
	if ps := stream.Msg().Problems; len(ps) != 1 || ps[0].Reason != "CrashLoopBackOff" {
		t.Fatalf("got %v", ps)
	}
	h.mgr.mu.Lock()
	req := h.mgr.lastProblems
	h.mgr.mu.Unlock()
	if req.GetContext() != "dev" || len(req.GetNamespaces()) != 1 {
		t.Fatalf("request %v", req)
	}
	if h.srv.Activity().Open() == 0 {
		t.Fatal("an open stream must count as a connected client")
	}
	cancel()
	stream.Close()
}

func TestWatchProblemsErrors(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.mgr.problemsErr = fmt.Errorf("%w: nope", kube.ErrContextNotFound)
	c := resClient(h)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.WatchProblems(ctx, connect.NewRequest(&ketuiv1.WatchProblemsRequest{Context: "gone"}))
	if err == nil {
		for stream.Receive() {
		}
		err = stream.Err()
	}
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("want NotFound, got %v", err)
	}
}
