package kube

import (
	"context"
	"os"
	"testing"
	"time"

	ketuiv1 "ketui/gen/ketui/v1"
)

// TestSmokeProblemsRealCluster prints the Problems of a real Context. READ-ONLY (list/watch only).
// Run with: KETUI_SMOKE_CONTEXT=<ctx> go test ./internal/kube -run SmokeProblems -v
func TestSmokeProblemsRealCluster(t *testing.T) {
	name := os.Getenv("KETUI_SMOKE_CONTEXT")
	if name == "" {
		t.Skip("KETUI_SMOKE_CONTEXT not set")
	}
	m, err := NewManager(Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	ch, err := m.WatchProblems(ctx, &ketuiv1.WatchProblemsRequest{Context: name})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case r, ok := <-ch:
		if !ok {
			t.Fatal("stream closed")
		}
		t.Logf("%d problems", len(r.Problems))
		for _, p := range r.Problems {
			ref := p.GetSummary().GetRef()
			t.Logf("%-8s %-12s %-20s %-40s %-26s ×%d %s", p.Severity.String()[7:], ref.GetKind().GetKind(), ref.GetNamespace(), ref.GetName(), p.Reason, p.Count, p.Message)
		}
	case <-ctx.Done():
		t.Fatal("no problems list within 60s")
	}
}
