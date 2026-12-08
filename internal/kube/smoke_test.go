package kube

import (
	"context"
	"os"
	"testing"
	"time"

	ketuiv1 "ketui/gen/ketui/v1"
)

// TestSmokeRealCluster is a READ-ONLY check against a real kubeconfig Context (list/watch only).
// Run with: KETUI_SMOKE_CONTEXT=default go test ./internal/kube -run Smoke -v
func TestSmokeRealCluster(t *testing.T) {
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
	kinds, err := m.Kinds(ctx, name)
	if err != nil {
		// Unreachable cluster: the Watch must report it as a STATUS, not hang silently.
		t.Logf("discovery failed: %v", err)
		ch, err := m.Watch(ctx, kindWatch(name, kindRefOf("", "Pod")))
		if err != nil {
			t.Fatal(err)
		}
		ev := next(t, ch)
		t.Logf("first event: %v %v", ev.Type, ev.Status)
		time.Sleep(200 * time.Millisecond)
		t.Logf("contexts: %v", m.Contexts())
		return
	}
	t.Logf("%d kinds", len(kinds))
	start := time.Now()
	ch, err := m.Watch(ctx, kindWatch(name, kindRefOf("", "Pod")))
	if err != nil {
		t.Fatal(err)
	}
	pods := flat(snapshot(t, ch))
	t.Logf("%d pods in %v", len(pods), time.Since(start))
	for i, p := range pods {
		if i >= 5 {
			break
		}
		t.Logf("  %s/%s %v %q %v", p.Ref.Namespace, p.Ref.Name, p.Health, p.Status, p.Fields)
	}
	dch, err := m.Watch(ctx, kindWatch(name, kindRefOf("apps", "Deployment")))
	if err != nil {
		t.Fatal(err)
	}
	deps := flat(snapshot(t, dch))
	t.Logf("%d deployments", len(deps))
	if len(deps) > 0 {
		root := deps[0].Ref
		g, err := m.WatchGraph(ctx, &ketuiv1.WatchGraphRequest{Root: root})
		if err != nil {
			t.Fatal(err)
		}
		gr := <-g
		t.Logf("graph of %s: %d nodes, %d edges", root.Name, len(gr.Nodes), len(gr.Edges))
		ev, err := m.Watch(ctx, &ketuiv1.WatchRequest{Context: name, Selector: &ketuiv1.WatchRequest_Related{Related: &ketuiv1.RelatedSelector{From: root, Relation: "pods"}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("pods of %s: %d", root.Name, len(flat(snapshot(t, ev))))
	}
	for _, c := range m.Contexts() {
		if c.Name == name {
			t.Logf("context %s state %v %s; active %v", c.Name, c.State, c.Error, m.ActiveContexts())
		}
	}
}
