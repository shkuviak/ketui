package kube

import (
	"context"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"

	ketuiv1 "ketui/gen/ketui/v1"
)

func runningCoreKinds(cs *ctxState) int {
	n := 0
	for _, b := range builtins {
		if _, running := informerState(cs, informerKey{gvr: b.gvr}); b.core && running {
			n++
		}
	}
	return n
}

func TestWatchedKindLoadsBeforeBackgroundKinds(t *testing.T) {
	e, load := newSlowEnv(t, runningPod(om("a", "p", "p"), "n1"))
	watchKind(t, e, kindWatch(testCtx, kindRefOf("", "Pod")))
	cs, _ := e.m.ctxState(testCtx)
	if n := runningCoreKinds(cs); n != backgroundLoads {
		t.Fatalf("%d kinds load at once, want %d", n, backgroundLoads)
	}

	cronJobs := informerKey{gvr: gvrCronJobs} // the last in line
	watchKind(t, e, kindWatch(testCtx, kindRefOf("batch", "CronJob")))
	eventually(t, "the watched kind to start", func() bool { _, running := informerState(cs, cronJobs); return running })
	if n := runningCoreKinds(cs); n != backgroundLoads+1 {
		t.Errorf("%d kinds load, want the background ones and the watched one", n)
	}

	load()
	eventually(t, "every core kind to start", func() bool { return runningCoreKinds(cs) == len(coreGVRs) })
}

func TestEventsDoNotWaitForPods(t *testing.T) {
	e, _ := newSlowEnv(t, event(om("a", "ev", "ev"), "Normal", "Pulled", corev1.ObjectReference{Kind: "Pod", Name: "p", Namespace: "a", UID: "p"}))
	for _, namespaces := range [][]string{nil, {"a"}} {
		ev := next(t, watchKind(t, e, kindWatch(testCtx, kindRefOf("", "Event"), namespaces...)))
		if ev.Type != evAdded || len(ev.Summaries) != 1 {
			t.Errorf("namespaces %v: got %v", namespaces, ev)
		}
	}
}

// A core kind that has not started yet is no reason to say that there is nothing.
func TestOwnedAndProblemsWaitForKindsNotStartedYet(t *testing.T) {
	claim := pvc(ownedBy(om("a", "claim", "claim"), "example.com/v1", "Widget", "w", "w1"), corev1.ClaimBound, "v")
	crashed := podWith(omAt("a", "p", "p", time.Hour), corev1.PodRunning, crashing(7, time.Minute, "Error"))
	e, load := newSlowEnv(t, widget(om("a", "w", "w1"), "True"), claim, crashed)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	problems, err := e.m.WatchProblems(ctx, &ketuiv1.WatchProblemsRequest{Context: testCtx})
	if err != nil {
		t.Fatal(err)
	}
	load()
	rel := watchKind(t, e, relWatch(&ketuiv1.ResourceRef{Kind: kindRefOf("example.com", "Widget"), Namespace: "a", Name: "w"}, relOwned))
	if got := uids(flat(snapshot(t, rel))); len(got) != 1 || got[0] != "claim" {
		t.Errorf("owned = %v", got)
	}
	select {
	case res := <-problems:
		if len(res.Problems) == 0 {
			t.Error("the first list of problems is empty")
		}
	case <-time.After(5 * time.Second):
		t.Error("no problems")
	}
}
