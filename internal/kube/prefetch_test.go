package kube

import (
	"context"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	ketuiv1 "ketui/gen/ketui/v1"
)

func prefetched(cs *ctxState, k *ketuiv1.KindRef, scope ...string) bool {
	ki, err := cs.find(k, searchAgain)
	if err != nil {
		return false
	}
	_, ok := cs.pages.get(pageKeyOf(ki, scope), cs.m.clock.Now(), firstPageTTL)
	return ok
}

func TestPrefetchedKindHasRowsAtOnceThenCorrectsThem(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 200}, widget(om("a", "kept", "w1"), "True"), widget(om("a", "gone", "w2"), "True"))
	cs := e.warm(t)
	ref := kindRefOf("example.com", "Widget")
	if err := e.m.Prefetch(testCtx, []string{"a"}, []*ketuiv1.KindRef{kindRefOf("", "Nope"), ref}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the prefetch", func() bool { return prefetched(cs, ref, "a") })
	if exists, _ := informerState(cs, informerKey{gvr: gvrWidgets}); exists {
		t.Error("a prefetch must not watch the kind")
	}
	e.delete(t, gvrWidgets, "a", "gone")

	ch := watchKind(t, e, kindWatch(testCtx, ref, "a"))
	rows := map[string]bool{}
	for {
		ev := next(t, ch)
		for _, s := range ev.Summaries {
			rows[s.GetRef().GetUid()] = ev.Type != evDeleted
		}
		if ev.Type == evSynced {
			break
		}
	}
	if !rows["w1"] || rows["w2"] {
		t.Errorf("rows once synced = %v", rows)
	}
}

func TestPrefetchLeavesAColdContextAlone(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, widget(om("a", "w", "w1"), "True"))
	cs, _ := e.m.ctxState(testCtx)
	if err := e.m.Prefetch(testCtx, nil, []*ketuiv1.KindRef{kindRefOf("example.com", "Widget")}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if n := len(e.fc.dyn.Actions()); n != 0 || cs.isWarm() {
		t.Errorf("%d requests to a cold Context", n)
	}
}

// Namespaces are known while the pods still load, and then follow the cluster.
func TestNamespacesDoNotWait(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "b", UID: "b"}}, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "a", UID: "a"}})
	want := func() {
		t.Helper()
		if got, err := e.m.Namespaces(context.Background(), testCtx); err != nil || len(got) != 2 || got[0] != "a" {
			t.Errorf("namespaces = %v, %v", got, err)
		}
	}
	want() // cold
	e.warm(t)
	before := len(e.fc.meta.Actions())
	want()
	if n := len(e.fc.meta.Actions()); n != before {
		t.Error("asked the cluster for namespaces it holds")
	}
}
