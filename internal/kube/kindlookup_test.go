package kube

import (
	"context"
	"testing"
	"time"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Opening a kind KETUI doesn't know must not wait for discovery, which waits for every API group.
func TestCustomKindOpensWhileDiscoveryRuns(t *testing.T) {
	for _, version := range []string{"v1", ""} {
		e, _ := newSlowEnv(t, widget(om("a", "w", "w1"), "True"))
		go func() { _, _ = e.m.Kinds(context.Background(), testCtx) }()

		ref := &ketuiv1.KindRef{Group: "example.com", Version: version, Kind: "Widget"}
		rows := flat(snapshot(t, watchKind(t, e, kindWatch(testCtx, ref))))
		if len(rows) != 1 || rows[0].Fields["color"] == "" {
			t.Errorf("version %q: rows = %v", version, rows)
		}
		_, kind, err := e.m.ResolveKind(context.Background(), testCtx, ref)
		if err != nil || len(kind.Columns) != 4 {
			t.Errorf("version %q: kind = %v, %v", version, kind, err)
		}
	}
}

// Discovery older than its TTL is refreshed behind the user's back.
func TestOldDiscoveryDoesNotBlock(t *testing.T) {
	clock := newFakeClock()
	e := newTestEnv(t, clock, Options{})
	cs, _ := e.m.ctxState(testCtx)
	if _, err := e.m.Kinds(context.Background(), testCtx); err != nil {
		t.Fatal(err)
	}
	_, before := cs.kinds.last()
	clock.Advance(discoveryTTL + time.Second)

	cs.kinds.fetching.Lock() // a slow discovery is running
	done := make(chan error, 1)
	go func() {
		_, _, err := e.m.ResolveKind(context.Background(), testCtx, kindRefOf("example.com", "Widget"))
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(5 * time.Second):
		t.Error("waited for discovery")
	}
	cs.kinds.fetching.Unlock()
	eventually(t, "the refresh", func() bool { _, at := cs.kinds.last(); return at.After(before) })
}

// An informer started for an owner, before the kind's columns were known, shows them once opened.
func TestColumnsReachAnInformerThatRunsAlready(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, widget(om("a", "w", "w1"), "True"))
	cs := e.warm(t)
	if _, err := e.m.Kinds(context.Background(), testCtx); err != nil {
		t.Fatal(err)
	}
	ci := cs.acquireKey(informerKey{gvr: gvrWidgets})
	defer cs.releaseKey(ci)
	eventually(t, "the informer", ci.isSynced)
	if got := ci.summary("w1").Fields["color"]; got != "" {
		t.Fatalf("columns known too early: %q", got)
	}
	watchKind(t, e, kindWatch(testCtx, kindRefOf("example.com", "Widget")))
	eventually(t, "the columns", func() bool { return ci.summary("w1").Fields["color"] != "" })
}
