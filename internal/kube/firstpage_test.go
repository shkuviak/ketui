package kube

import (
	"context"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"

	ketuiv1 "ketui/gen/ketui/v1"
)

// slowLists is a dynamic client whose full lists wait until open is closed: the informers' (from
// resourceVersion 0) and the CRDs' (no limit). First pages answer at once.
type slowLists struct {
	dynamic.Interface
	open chan struct{}
}

func (c slowLists) IsWatchListSemanticsUnSupported() bool { return true }

func (c slowLists) Resource(gvr schema.GroupVersionResource) dynamic.NamespaceableResourceInterface {
	r := c.Interface.Resource(gvr)
	return slowResource{NamespaceableResourceInterface: r, slowNamespace: slowNamespace{r, c.open}}
}

type slowResource struct {
	dynamic.NamespaceableResourceInterface
	slowNamespace slowNamespace
}

func (r slowResource) Namespace(ns string) dynamic.ResourceInterface {
	return slowNamespace{r.NamespaceableResourceInterface.Namespace(ns), r.slowNamespace.open}
}

func (r slowResource) List(ctx context.Context, opts metav1.ListOptions) (*unstructured.UnstructuredList, error) {
	return r.slowNamespace.List(ctx, opts)
}

type slowNamespace struct {
	dynamic.ResourceInterface
	open chan struct{}
}

func (r slowNamespace) List(ctx context.Context, opts metav1.ListOptions) (*unstructured.UnstructuredList, error) {
	if opts.ResourceVersion == "0" || opts.Limit == 0 {
		<-r.open
	}
	return r.ResourceInterface.List(ctx, opts)
}

// slowDiscovery is a discovery client that answers once open is closed.
type slowDiscovery struct {
	discovery.CachedDiscoveryInterface
	open chan struct{}
}

func (d slowDiscovery) ServerGroupsAndResources() ([]*metav1.APIGroup, []*metav1.APIResourceList, error) {
	<-d.open
	return d.CachedDiscoveryInterface.ServerGroupsAndResources()
}

func (d slowDiscovery) ServerGroups() (*metav1.APIGroupList, error) {
	<-d.open
	return d.CachedDiscoveryInterface.ServerGroups()
}

// newSlowEnv is a test cluster whose full lists and discovery wait for load().
func newSlowEnv(t *testing.T, objs ...runtime.Object) (e *testEnv, load func()) {
	t.Helper()
	e = newTestEnv(t, realClock{}, Options{}, objs...)
	open := make(chan struct{})
	build := e.m.newClients
	e.m.newClients = func(name string) (*ctxClients, error) {
		cl, err := build(name)
		if err != nil {
			return nil, err
		}
		cl.pub.Dynamic = slowLists{cl.pub.Dynamic, open}
		cl.pub.Discovery = slowDiscovery{cl.pub.Discovery, open}
		return cl, nil
	}
	loaded := false
	load = func() {
		if !loaded {
			loaded = true
			close(open)
		}
	}
	t.Cleanup(load)
	return e, load
}

func watchKind(t *testing.T, e *testEnv, req *ketuiv1.WatchRequest) <-chan *ketuiv1.WatchEvent {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ch, err := e.m.Watch(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	return ch
}

func TestFirstPageArrivesWhileKindAndDiscoveryLoad(t *testing.T) {
	e, load := newSlowEnv(t,
		runningPod(om("a", "one", "a-1"), "n1"),
		runningPod(om("b", "out-of-scope", "b-1"), "n1"),
		runningPod(om("c", "two", "c-1"), "n1"))
	discovered := make(chan struct{})
	go func() {
		defer close(discovered)
		_, _ = e.m.Kinds(context.Background(), testCtx) // what every Tab asks at startup
	}()

	ch := watchKind(t, e, kindWatch(testCtx, kindRefOf("", "Pod"), "c", "a"))
	var early []string
	for len(early) < 2 {
		ev := next(t, ch)
		if ev.Type != evAdded {
			t.Fatalf("want ADDED while loading, got %v", ev)
		}
		early = append(early, uids(ev.Summaries)...)
	}
	if early[0] != "a-1" || early[1] != "c-1" {
		t.Fatalf("first page = %v", early)
	}
	select {
	case <-discovered:
		t.Fatal("discovery was meant to be still running")
	default:
	}
	expectNone(t, ch, 200*time.Millisecond) // no SYNCED before the full list

	load()
	if again := flat(snapshot(t, ch)); len(again) != 0 {
		t.Errorf("rows already sent came again: %v", uids(again))
	}
}

func TestFullListCorrectsFirstPage(t *testing.T) {
	e, load := newSlowEnv(t,
		runningPod(om("a", "changed", "a-1"), "n1"),
		runningPod(om("a", "gone", "a-2"), "n1"),
		runningPod(om("a", "same", "a-3"), "n1"))
	ch := watchKind(t, e, kindWatch(testCtx, kindRefOf("", "Pod")))
	if ev := next(t, ch); ev.Type != evAdded || len(ev.Summaries) != 3 {
		t.Fatalf("want the first page, got %v", ev)
	}
	changed := runningPod(om("a", "changed", "a-1"), "n1")
	changed.ResourceVersion = "2"
	e.update(t, changed)
	e.delete(t, gvrPods, "a", "gone")
	e.create(t, runningPod(om("a", "new", "a-4"), "n1"))
	load()

	for _, want := range []struct {
		typ ketuiv1.WatchEvent_Type
		uid string
	}{{evAdded, "a-4"}, {evModified, "a-1"}, {evDeleted, "a-2"}, {evSynced, ""}} {
		ev := next(t, ch)
		got := ""
		if len(ev.Summaries) == 1 {
			got = uids(ev.Summaries)[0]
		}
		if ev.Type != want.typ || got != want.uid {
			t.Fatalf("got %v %v, want %v %s", ev.Type, uids(ev.Summaries), want.typ, want.uid)
		}
	}
}

func TestFirstPageKeepsLabelSelector(t *testing.T) {
	e, _ := newSlowEnv(t,
		runningPod(withLabels(om("a", "x", "x"), "app", "web"), "n1"),
		runningPod(withLabels(om("a", "y", "y"), "app", "db"), "n1"))
	req := kindWatch(testCtx, kindRefOf("", "Pod"))
	req.GetKind().LabelSelector = "app=web"
	if ev := next(t, watchKind(t, e, req)); ev.Type != evAdded || len(ev.Summaries) != 1 || uids(ev.Summaries)[0] != "x" {
		t.Fatalf("first page = %v", ev)
	}
}

// Neither the informers nor a first page read the content of Secrets and ConfigMaps.
func TestSecretsAndConfigMapsAreListedAsMetadata(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{}, configMap(om("a", "cm", "cm1")), secret(om("a", "sec", "s1")))
	cs := e.warm(t)
	for gvr, want := range map[schema.GroupVersionResource]string{gvrConfigMaps: "cm1", gvrSecrets: "s1"} {
		page, err := cs.listFirst(context.Background(), builtinByGVR(gvr), "a", labels.Everything())
		if err != nil {
			t.Fatal(err)
		}
		if got := uids(page); len(got) != 1 || got[0] != want {
			t.Errorf("%s: first page = %v", gvr.Resource, got)
		}
		if cs.informersFor(gvr)[0].summary(types.UID(want)) == nil {
			t.Errorf("%s: not in the cache", gvr.Resource)
		}
	}
	for _, a := range e.fc.dyn.Actions() {
		if metadataOnly[a.GetResource()] {
			t.Errorf("full objects asked: %s %s", a.GetVerb(), a.GetResource().Resource)
		}
	}
}

func TestBuiltinKindsMatchDiscovery(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	kinds, err := e.m.Kinds(context.Background(), testCtx)
	if err != nil {
		t.Fatal(err)
	}
	discovered := map[string]*ketuiv1.Kind{}
	for _, k := range kinds {
		discovered[k.Group+"/"+k.Kind] = k
	}
	for _, b := range e.m.BuiltinKinds() {
		id := b.Group + "/" + b.Kind
		d := discovered[id]
		if d == nil || len(d.Columns) != len(b.Columns) || d.Resource != b.Resource || d.Version != b.Version {
			t.Errorf("%s: built-in %v, discovered %v", id, b, d)
		}
	}
}
