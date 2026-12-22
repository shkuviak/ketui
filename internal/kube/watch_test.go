package kube

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

func next(t *testing.T, ch <-chan *ketuiv1.WatchEvent) *ketuiv1.WatchEvent {
	t.Helper()
	select {
	case ev, ok := <-ch:
		if !ok {
			t.Fatal("watch channel closed")
		}
		return ev
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for a watch event")
	}
	return nil
}

// snapshot reads ADDED events up to SYNCED and returns the ADDED batches.
func snapshot(t *testing.T, ch <-chan *ketuiv1.WatchEvent) [][]*ketuiv1.Summary {
	t.Helper()
	var batches [][]*ketuiv1.Summary
	for {
		ev := next(t, ch)
		switch ev.Type {
		case evAdded:
			batches = append(batches, ev.Summaries)
		case evSynced:
			return batches
		default:
			t.Fatalf("unexpected %v before SYNCED", ev.Type)
		}
	}
}

func flat(b [][]*ketuiv1.Summary) []*ketuiv1.Summary {
	var out []*ketuiv1.Summary
	for _, x := range b {
		out = append(out, x...)
	}
	return out
}

func expectNone(t *testing.T, ch <-chan *ketuiv1.WatchEvent, d time.Duration) {
	t.Helper()
	select {
	case ev := <-ch:
		t.Fatalf("unexpected event %v %v", ev.Type, uids(ev.Summaries))
	case <-time.After(d):
	}
}

func kindWatch(ctxName string, k *ketuiv1.KindRef, ns ...string) *ketuiv1.WatchRequest {
	return &ketuiv1.WatchRequest{Context: ctxName, Namespaces: ns, Selector: &ketuiv1.WatchRequest_Kind{Kind: &ketuiv1.KindSelector{Kind: k}}}
}

func relWatch(from *ketuiv1.ResourceRef, rel string) *ketuiv1.WatchRequest {
	return &ketuiv1.WatchRequest{Context: testCtx, Selector: &ketuiv1.WatchRequest_Related{Related: &ketuiv1.RelatedSelector{From: from, Relation: rel}}}
}

func TestWatchKindSnapshotAndBatchedChanges(t *testing.T) {
	var objs []runtime.Object
	for i := 0; i < 1203; i++ {
		objs = append(objs, runningPod(om("a", fmt.Sprintf("p%04d", i), fmt.Sprintf("a-%d", i)), "n1"))
	}
	objs = append(objs, runningPod(om("b", "other", "b-0"), "n1"))
	e := newTestEnv(t, realClock{}, Options{}, objs...)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, kindWatch(testCtx, kindRefOf("", "Pod"), "a"))
	if err != nil {
		t.Fatal(err)
	}
	batches := snapshot(t, ch)
	if len(batches) != 3 || len(batches[0]) != snapshotChunk || len(batches[2]) != 203 {
		t.Fatalf("snapshot batches: %d", len(batches))
	}
	all := flat(batches)
	if len(all) != 1203 || all[0].GetRef().GetName() != "p0000" {
		t.Fatalf("snapshot has %d pods", len(all))
	}
	if all[0].GetRef().GetContext() != testCtx || all[0].GetPod() == nil {
		t.Errorf("bad summary %v", all[0])
	}

	// Several changes made at once arrive in one batch, ≤100ms later, in ADDED/MODIFIED/DELETED order.
	start := time.Now()
	e.create(t, runningPod(om("a", "new", "a-new"), "n1"))
	e.create(t, runningPod(om("b", "ignored", "b-new"), "n1")) // outside the scope
	mod := runningPod(om("a", "p0001", "a-1"), "n1")
	mod.ResourceVersion = "2"
	mod.Status.ContainerStatuses[0].State = waiting("CrashLoopBackOff")
	e.update(t, mod)
	e.delete(t, gvrPods, "a", "p0002")

	ev := next(t, ch)
	if ev.Type != evAdded || len(ev.Summaries) != 1 || ev.Summaries[0].GetRef().GetName() != "new" {
		t.Fatalf("want ADDED new, got %v %v", ev.Type, uids(ev.Summaries))
	}
	ev = next(t, ch)
	if ev.Type != evModified || ev.Summaries[0].GetRef().GetName() != "p0001" || ev.Summaries[0].Health != hError {
		t.Fatalf("want MODIFIED p0001, got %v %v", ev.Type, uids(ev.Summaries))
	}
	ev = next(t, ch)
	if ev.Type != evDeleted || ev.Summaries[0].GetRef().GetName() != "p0002" {
		t.Fatalf("want DELETED p0002, got %v %v", ev.Type, uids(ev.Summaries))
	}
	if el := time.Since(start); el < watchBatchWindow/2 {
		t.Errorf("changes were not batched (arrived after %v)", el)
	}
	expectNone(t, ch, 300*time.Millisecond)

	cancel()
	eventually(t, "channel closed", func() bool {
		select {
		case _, ok := <-ch:
			return !ok
		default:
			return false
		}
	})
}

func TestWatchLabelSelector(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{},
		runningPod(withLabels(om("a", "x", "x"), "app", "web"), "n1"),
		runningPod(withLabels(om("a", "y", "y"), "app", "db"), "n1"))
	e.warm(t) // the fake client loses changes made while an informer starts
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := kindWatch(testCtx, kindRefOf("", "Pod"))
	req.GetKind().LabelSelector = "app=web"
	ch, err := e.m.Watch(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if got := uids(flat(snapshot(t, ch))); len(got) != 1 || got[0] != "x" {
		t.Fatalf("snapshot %v", got)
	}
	p := runningPod(withLabels(om("a", "x", "x"), "app", "other"), "n1")
	p.ResourceVersion = "2"
	e.update(t, p)
	if ev := next(t, ch); ev.Type != evDeleted || ev.Summaries[0].GetRef().GetUid() != "x" {
		t.Fatalf("relabelled pod must leave the set: %v", ev)
	}
	req.GetKind().LabelSelector = "app in ("
	if _, err := e.m.Watch(ctx, req); !errors.Is(err, ErrInvalidRequest) {
		t.Errorf("want ErrInvalidRequest, got %v", err)
	}
}

func TestWatchForbiddenStatus(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1})
	e.fc.dyn.PrependReactor("list", "widgets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "example.com", Resource: "widgets"}, "", errors.New("rbac says no"))
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, kindWatch(testCtx, kindRefOf("example.com", "Widget")))
	if err != nil {
		t.Fatal(err)
	}
	ev := next(t, ch)
	if ev.Type != evStatus || ev.Status.Code != ketuiv1.StreamStatus_CODE_FORBIDDEN {
		t.Fatalf("want STATUS FORBIDDEN, got %v", ev)
	}
	expectNone(t, ch, 200*time.Millisecond)
	// Forbidden on one kind does not degrade the Context.
	eventually(t, "context READY", func() bool {
		for _, c := range e.m.Contexts() {
			if c.Name == testCtx {
				return c.State == ketuiv1.ConnectionState_CONNECTION_STATE_READY
			}
		}
		return false
	})
}

func TestWatchAuthErrorDegradesContext(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	e.fc.dyn.PrependReactor("list", "services", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewUnauthorized("token expired")
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, kindWatch(testCtx, kindRefOf("", "Service")))
	if err != nil {
		t.Fatal(err)
	}
	if ev := next(t, ch); ev.Type != evStatus || ev.Status.Code != ketuiv1.StreamStatus_CODE_AUTH_ERROR {
		t.Fatalf("want STATUS AUTH_ERROR, got %v", ev)
	}
	eventually(t, "context AUTH_ERROR", func() bool {
		return e.m.Contexts()[0].State == ketuiv1.ConnectionState_CONNECTION_STATE_AUTH_ERROR && e.m.Contexts()[0].Error != ""
	})
}

func TestWatchRelatedLive(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, relationFixture()...)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	from := &ketuiv1.ResourceRef{Kind: kindRefOf("", "Service"), Namespace: "ns", Name: "web-svc"}
	ch, err := e.m.Watch(ctx, relWatch(from, relPods))
	if err != nil {
		t.Fatal(err)
	}
	if got := uids(flat(snapshot(t, ch))); len(got) != 2 || got[0] != "p1" || got[1] != "p2" {
		t.Fatalf("snapshot %v", got)
	}
	// A new matching pod joins the set.
	e.create(t, runningPod(withLabels(om("ns", "web-new", "p4"), "app", "web"), "n1"))
	if ev := next(t, ch); ev.Type != evAdded || uids(ev.Summaries)[0] != "p4" {
		t.Fatalf("want ADDED p4, got %v %v", ev.Type, uids(ev.Summaries))
	}
	// A member that changes is MODIFIED.
	p := runningPod(withLabels(om("ns", "web-new", "p4"), "app", "web", "x", "y"), "n1")
	p.ResourceVersion = "5"
	e.update(t, p)
	if ev := next(t, ch); ev.Type != evModified || uids(ev.Summaries)[0] != "p4" {
		t.Fatalf("want MODIFIED p4, got %v %v", ev.Type, uids(ev.Summaries))
	}
	// Changing the `from` object re-evaluates the set: the selector now matches nothing.
	svc := service(om("ns", "web-svc", "s1"), map[string]string{"app": "nothing"})
	svc.ResourceVersion = "2"
	e.update(t, svc)
	ev := next(t, ch)
	if ev.Type != evDeleted || len(ev.Summaries) != 3 {
		t.Fatalf("want DELETED x3, got %v %v", ev.Type, uids(ev.Summaries))
	}
	// The `from` object disappears: STATUS NOT_FOUND.
	e.delete(t, gvrServices, "ns", "web-svc")
	if ev := next(t, ch); ev.Type != evStatus || ev.Status.Code != ketuiv1.StreamStatus_CODE_NOT_FOUND {
		t.Fatalf("want STATUS NOT_FOUND, got %v", ev)
	}
	// It comes back: STATUS OK and members again.
	e.create(t, service(om("ns", "web-svc", "s1b"), map[string]string{"app": "web"}))
	if ev := next(t, ch); ev.Type != evStatus || ev.Status.Code != codeOK {
		t.Fatalf("want STATUS OK, got %v", ev)
	}
	if ev := next(t, ch); ev.Type != evAdded || len(ev.Summaries) != 3 {
		t.Fatalf("want ADDED x3, got %v %v", ev.Type, uids(ev.Summaries))
	}
}

func TestWatchRelatedEventsOfDeployment(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, relationFixture()...)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, relWatch(&ketuiv1.ResourceRef{Kind: kindRefOf("apps", "Deployment"), Namespace: "ns", Name: "web"}, relEvents))
	if err != nil {
		t.Fatal(err)
	}
	if got := uids(flat(snapshot(t, ch))); len(got) != 1 || got[0] != "e2" {
		t.Fatalf("snapshot %v", got)
	}
}

func TestWatchRequestErrors(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	ctx := context.Background()
	if _, err := e.m.Watch(ctx, &ketuiv1.WatchRequest{Context: testCtx}); !errors.Is(err, ErrInvalidRequest) {
		t.Errorf("no selector: %v", err)
	}
	if _, err := e.m.Watch(ctx, kindWatch(testCtx, kindRefOf("", "Nope"))); !errors.Is(err, ErrKindNotFound) {
		t.Errorf("unknown kind: %v", err)
	}
	if _, err := e.m.Watch(ctx, kindWatch("nope", kindRefOf("", "Pod"))); !errors.Is(err, ErrContextNotFound) {
		t.Errorf("unknown context: %v", err)
	}
	if _, err := e.m.Watch(ctx, relWatch(&ketuiv1.ResourceRef{Kind: kindRefOf("", "ConfigMap"), Namespace: "ns", Name: "x"}, relNode)); !errors.Is(err, ErrUnknownRelation) {
		t.Errorf("relation that does not apply: %v", err)
	}
	if len(e.m.ActiveContexts()) != 0 {
		t.Error("failed Watches must not warm the Context")
	}
}

func TestKubeconfigReload(t *testing.T) {
	dir := t.TempDir()
	path := writeKubeconfig(t, dir, testCtx, "other")
	fc := newFakeCluster(t, runningPod(om("a", "p", "p"), "n1"))
	m, err := newManager(Options{Kubeconfig: path}, deps{newClients: fc.factory})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sub := m.SubscribeContexts(ctx)
	ch, err := m.Watch(ctx, kindWatch(testCtx, kindRefOf("", "Pod")))
	if err != nil {
		t.Fatal(err)
	}
	snapshot(t, ch)
	eventually(t, "context READY", func() bool {
		return m.Contexts()[1].State == ketuiv1.ConnectionState_CONNECTION_STATE_READY
	})
	for len(sub) > 0 {
		<-sub
	}

	// Remove the watched Context from kubeconfig (atomic rename, like kubectl does).
	writeKubeconfig(t, dir, "other", "third")
	select {
	case <-sub:
	case <-time.After(5 * time.Second):
		t.Fatal("no ContextEvent after kubeconfig change")
	}
	ev := next(t, ch)
	if ev.Type != evStatus || ev.Status.Code != ketuiv1.StreamStatus_CODE_NOT_FOUND {
		t.Fatalf("want STATUS NOT_FOUND, got %v", ev)
	}
	if _, ok := <-ch; ok {
		t.Fatal("watch must end when its Context is removed")
	}
	names := []string{}
	for _, c := range m.Contexts() {
		names = append(names, c.Name)
	}
	if len(names) != 2 || names[0] != "other" || names[1] != "third" {
		t.Errorf("contexts after reload: %v", names)
	}
	if len(m.ActiveContexts()) != 0 {
		t.Errorf("active contexts after removal: %v", m.ActiveContexts())
	}
	_ = os.WriteFile(filepath.Join(dir, "unrelated"), []byte("x"), 0o600)
}

func TestCloseEndsEverything(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	ctx := context.Background()
	sub := e.m.SubscribeContexts(ctx)
	ch, err := e.m.Watch(ctx, kindWatch(testCtx, kindRefOf("", "Pod")))
	if err != nil {
		t.Fatal(err)
	}
	snapshot(t, ch)
	e.m.Close()
	for range ch {
	}
	for range sub {
	}
	if len(e.m.ActiveContexts()) != 0 {
		t.Error("contexts still active after Close")
	}
	if _, err := e.m.Watch(ctx, kindWatch(testCtx, kindRefOf("", "Pod"))); !errors.Is(err, ErrClosed) {
		t.Errorf("Watch after Close: %v", err)
	}
	_ = corev1.ClaimBound
}
