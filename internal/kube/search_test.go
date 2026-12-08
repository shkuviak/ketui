package kube

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"

	ketuiv1 "ketui/gen/ketui/v1"
)

func TestMatchTier(t *testing.T) {
	cases := []struct {
		name, q string
		want    int
	}{
		{"api", "api", matchExact},
		{"api-server", "api", matchPrefix},
		{"my-api", "api", matchSubstring},
		{"a-p-i", "api", matchSubsequence},
		{"pia", "api", matchNone},
	}
	for _, c := range cases {
		if got := matchTier(c.name, c.q); got != c.want {
			t.Errorf("matchTier(%q, %q) = %d, want %d", c.name, c.q, got, c.want)
		}
	}
}

func searchNames(t *testing.T, m *manager, req *ketuiv1.SearchRequest) []string {
	t.Helper()
	req.Context = testCtx
	sums, err := m.Search(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]string, len(sums))
	for i, s := range sums {
		out[i] = s.GetRef().GetKind().GetKind() + ":" + s.GetRef().GetNamespace() + "/" + s.GetRef().GetName()
	}
	return out
}

func TestSearch(t *testing.T) {
	env := newTestEnv(t, newFakeClock(), Options{},
		runningPod(om("a", "api", "p1"), "node-1"),
		runningPod(om("a", "api-7d9f", "p2"), "node-1"),
		runningPod(om("b", "my-api", "p3"), "node-1"),
		configMap(om("a", "a-p-i-config", "c1")),
		configMap(om("b", "unrelated", "c2")),
		nodeObj("api-node", "n1", true),
		event(om("a", "api.17abc", "e1"), "Normal", "Started", corev1.ObjectReference{Kind: "Pod", Namespace: "a", Name: "api", UID: "p1"}),
	)

	// Cold Context: nothing, and no informer gets started.
	if got := searchNames(t, env.m, &ketuiv1.SearchRequest{Query: "api"}); len(got) != 0 {
		t.Fatalf("cold search: %v", got)
	}
	cs, _ := env.m.ctxState(testCtx)
	if n := len(cs.allInformers()); n != 0 || cs.isWarm() {
		t.Fatalf("search started %d informers", n)
	}

	env.warm(t)
	before := len(cs.allInformers())

	got := searchNames(t, env.m, &ketuiv1.SearchRequest{Query: "API"})
	want := []string{"Pod:a/api", "Pod:a/api-7d9f", "Node:/api-node", "Pod:b/my-api", "ConfigMap:a/a-p-i-config"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}

	// Namespace scope applies to namespaced kinds only.
	got = searchNames(t, env.m, &ketuiv1.SearchRequest{Query: "api", Namespaces: []string{"b"}})
	if len(got) != 2 || got[0] != "Node:/api-node" || got[1] != "Pod:b/my-api" {
		t.Fatalf("scoped: %v", got)
	}

	// Limit.
	if got = searchNames(t, env.m, &ketuiv1.SearchRequest{Query: "api", Limit: 2}); len(got) != 2 || got[0] != "Pod:a/api" {
		t.Fatalf("limit: %v", got)
	}
	// Empty query.
	if got = searchNames(t, env.m, &ketuiv1.SearchRequest{Query: "  "}); len(got) != 0 {
		t.Fatalf("empty query: %v", got)
	}
	if after := len(cs.allInformers()); after != before {
		t.Fatalf("search changed informers: %d -> %d", before, after)
	}
}
