package kube

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

func graphFor(t *testing.T, e *testEnv, root *ketuiv1.ResourceRef, depth int32, ns ...string) *ketuiv1.Graph {
	t.Helper()
	root.Context = testCtx
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.WatchGraph(ctx, &ketuiv1.WatchGraphRequest{Root: root, Depth: depth, Namespaces: ns})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case g := <-ch:
		return g
	case <-time.After(5 * time.Second):
		t.Fatal("no graph")
	}
	return nil
}

func graphNodes(g *ketuiv1.Graph) map[string]*ketuiv1.GraphNode {
	out := map[string]*ketuiv1.GraphNode{}
	for _, n := range g.Nodes {
		out[n.Summary.GetRef().GetUid()] = n
	}
	return out
}

func graphEdges(g *ketuiv1.Graph) []string {
	var out []string
	for _, e := range g.Edges {
		out = append(out, e.FromUid+"-"+e.Relation+"->"+e.ToUid)
	}
	sort.Strings(out)
	return out
}

func TestGraphBFS(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, relationFixture()...)
	g := graphFor(t, e, &ketuiv1.ResourceRef{Kind: kindRefOf("apps", "Deployment"), Namespace: "ns", Name: "web"}, 0)
	if g.RootUid != "d1" {
		t.Fatalf("root %q", g.RootUid)
	}
	nodes := graphNodes(g)
	wantDepth := map[string]int32{"d1": 0, "rs1": 1, "p1": 1, "p2": 1, "cm1": 1, "n1": 2, "s1": 2, "p3": 2}
	got := map[string]int32{}
	for uid, n := range nodes {
		got[uid] = n.Depth
	}
	if !reflect.DeepEqual(got, wantDepth) {
		t.Fatalf("nodes/depths = %v, want %v", got, wantDepth)
	}
	wantEdges := []string{
		// d1-pods->p1/p2 are pruned: d1-owned->rs1-owned->p1/p2 already shows them.
		"cm1-pods->p3", "d1-configmaps->cm1", "d1-owned->rs1",
		"p1-node->n1", "p1-services->s1", "p2-node->n1", "p2-services->s1", "rs1-owned->p1", "rs1-owned->p2",
	}
	if ge := graphEdges(g); !reflect.DeepEqual(ge, wantEdges) {
		t.Errorf("edges = %v\nwant    %v", ge, wantEdges)
	}
	for _, n := range g.Nodes {
		if n.OutOfScope {
			t.Errorf("%s out of scope without a scope", n.Summary.GetRef().GetName())
		}
		if n.Summary.GetRef().GetKind().GetKind() == "Event" {
			t.Error("events must not be in the graph")
		}
	}

	// Depth 1 stops after the first ring.
	g = graphFor(t, e, &ketuiv1.ResourceRef{Kind: kindRefOf("apps", "Deployment"), Namespace: "ns", Name: "web"}, 1)
	if len(g.Nodes) != 5 {
		t.Errorf("depth 1: %d nodes", len(g.Nodes))
	}
}

func TestGraphOutOfScope(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, relationFixture()...)
	g := graphFor(t, e, &ketuiv1.ResourceRef{Kind: kindRefOf("", "Pod"), Namespace: "ns", Name: "other"}, 1, "elsewhere")
	nodes := graphNodes(g)
	if !nodes["p3"].OutOfScope || !nodes["cm1"].OutOfScope || !nodes["sec1"].OutOfScope {
		t.Error("namespaced nodes outside the scope must be out_of_scope")
	}
	if nodes["n2"] == nil || nodes["n2"].OutOfScope {
		t.Error("cluster-scoped nodes are never out_of_scope")
	}
	g = graphFor(t, e, &ketuiv1.ResourceRef{Kind: kindRefOf("", "Pod"), Namespace: "ns", Name: "other"}, 1, "ns")
	for _, n := range g.Nodes {
		if n.OutOfScope {
			t.Errorf("%s should be in scope", n.Summary.GetRef().GetName())
		}
	}
}

func TestGraphCap(t *testing.T) {
	objs := []runtime.Object{nodeObj("big", "big", true)}
	for i := 0; i < 400; i++ {
		objs = append(objs, runningPod(om("ns", fmt.Sprintf("p%03d", i), fmt.Sprintf("p%03d", i)), "big"))
	}
	e := newTestEnv(t, realClock{}, Options{}, objs...)
	g := graphFor(t, e, &ketuiv1.ResourceRef{Kind: kindRefOf("", "Node"), Name: "big"}, 2)
	if len(g.Nodes) != graphMaxNodes {
		t.Fatalf("got %d nodes, want the cap %d", len(g.Nodes), graphMaxNodes)
	}
	nodes := graphNodes(g)
	for _, ed := range g.Edges {
		if nodes[ed.FromUid] == nil || nodes[ed.ToUid] == nil {
			t.Fatalf("edge %v points outside the graph", ed)
		}
	}
	if len(g.Edges) != graphMaxNodes-1 {
		t.Errorf("edges = %d", len(g.Edges))
	}
}

func TestWatchGraphUpdates(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, relationFixture()...)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	root := &ketuiv1.ResourceRef{Context: testCtx, Kind: kindRefOf("apps", "ReplicaSet"), Namespace: "ns", Name: "web-1"}
	ch, err := e.m.WatchGraph(ctx, &ketuiv1.WatchGraphRequest{Root: root})
	if err != nil {
		t.Fatal(err)
	}
	recv := func(d time.Duration) *ketuiv1.Graph {
		select {
		case g := <-ch:
			return g
		case <-time.After(d):
			return nil
		}
	}
	g := recv(5 * time.Second)
	if g == nil || graphNodes(g)["p1"] == nil {
		t.Fatal("no initial graph")
	}
	// A change outside the graph sends nothing.
	e.create(t, runningPod(om("zzz", "far", "far"), "n9"))
	if g := recv(600 * time.Millisecond); g != nil {
		t.Fatalf("unexpected graph after unrelated change")
	}
	// A change of a node in the graph re-sends it, debounced.
	start := time.Now()
	p := runningPod(withLabels(ownedBy(om("ns", "web-1-a", "p1"), "apps/v1", "ReplicaSet", "web-1", "rs1"), "app", "web"), "n1")
	p.ResourceVersion = "9"
	p.Status.Phase = "Failed"
	e.update(t, p)
	g = recv(5 * time.Second)
	if g == nil || graphNodes(g)["p1"].Summary.Health != hError {
		t.Fatal("graph not re-sent after a node changed")
	}
	if time.Since(start) < graphDebounce/2 {
		t.Error("graph updates must be debounced")
	}
	// A new pod of the ReplicaSet joins the graph.
	e.create(t, runningPod(withLabels(ownedBy(om("ns", "web-1-c", "p5"), "apps/v1", "ReplicaSet", "web-1", "rs1"), "app", "web"), "n1"))
	g = recv(5 * time.Second)
	if g == nil || graphNodes(g)["p5"] == nil {
		t.Fatal("new pod not in graph")
	}
}

// Secrets I may not list don't hold back the graph: it shows the rest.
func TestGraphWithForbiddenSecrets(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, relationFixture()...)
	e.fc.meta.PrependReactor("list", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", errors.New("rbac says no"))
	})
	nodes := graphNodes(graphFor(t, e, &ketuiv1.ResourceRef{Kind: kindRefOf("", "Pod"), Namespace: "ns", Name: "other"}, 1))
	if nodes["cm1"] == nil || nodes["n2"] == nil || nodes["sec1"] != nil {
		t.Errorf("nodes = %v", nodes)
	}
}
