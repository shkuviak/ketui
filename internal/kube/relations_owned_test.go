package kube

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

// ownedFixture: Widget w (example.com) owns a Gadget and a Sprocket of its own group, a Thing
// of another group (other.io) and a ConfigMap (core).
func ownedFixture() []runtime.Object {
	g := customObj(gvrGadgets, "Gadget", withLabels(ownedBy(om("ns", "g", "g1"), "example.com/v1", "Widget", "w", "w1"), "app", "w"), "True")
	return []runtime.Object{
		widget(om("ns", "w", "w1"), "True"),
		g,
		customObj(gvrSprockets, "Sprocket", ownedBy(om("ns", "s", "s1"), "example.com/v1", "Widget", "w", "w1"), ""),
		customObj(gvrThings, "Thing", ownedBy(om("ns", "t", "t1"), "example.com/v1", "Widget", "w", "w1"), ""),
		customObj(gvrGadgets, "Gadget", om("ns", "orphan", "g2"), ""),
		configMap(ownedBy(om("ns", "w-cfg", "cmw"), "example.com/v1", "Widget", "w", "w1")),
	}
}

func forbidSprockets(e *testEnv) {
	e.fc.meta.PrependReactor("list", "sprockets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "example.com", Resource: "sprockets"}, "", errors.New("rbac says no"))
	})
}

var metaGadgets = informerKey{gvr: gvrGadgets, meta: true}

// A Widget's `owned` finds a Gadget of its group although nothing watched gadgets: a
// metadata-only informer starts (after LazyKindDelay), the Gadget arrives as ADDED, SYNCED
// follows once the candidates synced; the forbidden Sprocket is skipped without a STATUS; a full
// gadgets informer upgrades the Summary; the candidate stops LazyKindIdle after the Watch ends.
func TestOwnedMetadataCandidates(t *testing.T) {
	clock := newFakeClock()
	e := newTestEnv(t, clock, Options{LazyKindIdle: 120, LazyKindDelayMs: 300}, ownedFixture()...)
	forbidSprockets(e)
	cs := e.warm(t)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, relWatch(&ketuiv1.ResourceRef{Kind: kindRefOf("example.com", "Widget"), Namespace: "ns", Name: "w"}, relOwned))
	if err != nil {
		t.Fatal(err)
	}
	// The `from` kind (widgets) is lazy too.
	eventually(t, "widget lease", func() bool { return refsOf(cs, informerKey{gvr: gvrWidgets}) == 1 })
	clock.Advance(300 * time.Millisecond)
	eventually(t, "candidate leases", func() bool {
		return refsOf(cs, metaGadgets) == 1 && refsOf(cs, informerKey{gvr: gvrSprockets, meta: true}) == 1
	})
	if refsOf(cs, informerKey{gvr: gvrThings, meta: true}) != 0 {
		t.Fatal("things (other group, not learned) must not be a candidate")
	}
	if _, running := informerState(cs, metaGadgets); running {
		t.Fatal("candidate started before LazyKindDelay")
	}
	clock.Advance(300 * time.Millisecond)

	var got []*ketuiv1.Summary
	for synced := false; !synced; {
		ev := next(t, ch)
		switch ev.Type {
		case evAdded:
			got = append(got, ev.Summaries...)
		case evSynced:
			synced = true
		case evStatus:
			if ev.Status.GetCode() != codeOK {
				t.Fatalf("unexpected status %v", ev.Status)
			}
		default:
			t.Fatalf("unexpected %v before SYNCED", ev.Type)
		}
	}
	if u := uids(got); !reflect.DeepEqual(u, []string{"cmw", "g1"}) {
		t.Fatalf("owned = %v, want [cmw g1]", u)
	}
	var g *ketuiv1.Summary
	for _, s := range got {
		if s.GetRef().GetUid() == "g1" {
			g = s
		}
	}
	// Generic Summary from metadata only.
	if g.GetRef().GetKind().GetKind() != "Gadget" || g.GetRef().GetName() != "g" || g.GetLabels()["app"] != "w" ||
		len(g.GetOwners()) != 1 || g.GetOwners()[0].GetUid() != "w1" || g.GetHealth() != hUnknown || g.GetFields()[colAge] == "" {
		t.Fatalf("metadata summary %v", g)
	}
	if !cs.listDenied(gvrSprockets) {
		t.Fatal("forbidden sprockets not remembered")
	}
	eventually(t, "forbidden candidate dropped", func() bool {
		exists, _ := informerState(cs, informerKey{gvr: gvrSprockets, meta: true})
		return !exists && refsOf(cs, informerKey{gvr: gvrSprockets, meta: true}) == 0
	})

	// A full gadgets informer (someone opens Gadgets) upgrades the member to a full Summary.
	gctx, gcancel := context.WithCancel(context.Background())
	if _, err := e.m.Watch(gctx, kindWatch(testCtx, kindRefOf("example.com", "Gadget"))); err != nil {
		t.Fatal(err)
	}
	eventually(t, "gadget lease", func() bool { return refsOf(cs, informerKey{gvr: gvrGadgets}) == 1 })
	clock.Advance(300 * time.Millisecond)
	upgraded := false
	for deadline := time.Now().Add(5 * time.Second); !upgraded && time.Now().Before(deadline); {
		clock.Advance(watchBatchWindow) // fire the batch timer
		select {
		case ev := <-ch:
			if ev.Type == evDeleted || (ev.Type == evStatus && ev.Status.GetCode() != codeOK) {
				t.Fatalf("unexpected %v %v", ev.Type, ev.Status)
			}
			if ev.Type == evModified && len(ev.Summaries) == 1 && ev.Summaries[0].GetRef().GetUid() == "g1" {
				if ev.Summaries[0].GetHealth() != hOK {
					t.Fatalf("upgraded summary health %v", ev.Summaries[0].GetHealth())
				}
				upgraded = true
			}
		case <-time.After(10 * time.Millisecond):
		}
	}
	if !upgraded {
		t.Fatal("no MODIFIED with the full Gadget Summary")
	}
	gcancel()

	// The candidate stops LazyKindIdle after the relation Watch ends.
	cancel()
	eventually(t, "candidate released", func() bool { return refsOf(cs, metaGadgets) == 0 })
	clock.Advance(119 * time.Second)
	if _, running := informerState(cs, metaGadgets); !running {
		t.Fatal("candidate stopped too early")
	}
	clock.Advance(time.Second)
	if exists, _ := informerState(cs, metaGadgets); exists {
		t.Fatal("candidate not stopped after LazyKindIdle")
	}
}

// Owner kinds are learned from the ownerReferences seen by running informers; a learned kind of
// another group becomes a candidate once nothing watches it fully.
func TestOwnedLearnedOwnerKinds(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, ownedFixture()...)
	cs := e.warm(t)
	widgetGK := schema.GroupKind{Group: "example.com", Kind: "Widget"}
	if got := cs.learnedOwnedKinds(widgetGK); !reflect.DeepEqual(got, []schema.GroupVersionResource{gvrConfigMaps}) {
		t.Fatalf("learned from core informers = %v", got)
	}
	if got := evalWait(t, cs, gvrWidgets, "ns", "w", relOwned); !reflect.DeepEqual(got, []string{"cmw", "g1", "s1"}) {
		t.Fatalf("owned before learning things = %v", got)
	}

	// Someone watches things for a while: the owner kind is learned.
	ki, err := cs.resolve(context.Background(), kindRefOf("other.io", "Thing"))
	if err != nil {
		t.Fatal(err)
	}
	ci := cs.acquireKind(ki, "")
	eventually(t, "things synced", ci.isSynced)
	cs.releaseKey(ci)
	cs.dropInformer(ci) // as if LazyKindIdle passed
	// (gadgets and sprockets were learned by their metadata informers.)
	want := []schema.GroupVersionResource{gvrConfigMaps, gvrGadgets, gvrSprockets, gvrThings}
	if got := cs.learnedOwnedKinds(widgetGK); !reflect.DeepEqual(got, want) {
		t.Fatalf("learned = %v", got)
	}
	if got := evalWait(t, cs, gvrWidgets, "ns", "w", relOwned); !reflect.DeepEqual(got, []string{"cmw", "g1", "s1", "t1"}) {
		t.Fatalf("owned after learning things = %v", got)
	}
}

func TestOwnedCandidateRules(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, ownedFixture()...)
	cs := e.warm(t)
	if _, err := cs.kindsOf(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	from := func(gvr schema.GroupVersionResource, ns, name string) node {
		t.Helper()
		ki := cs.kindByGVR(gvr)
		ci := cs.acquireKind(ki, "")
		t.Cleanup(func() { cs.releaseKey(ci) })
		eventually(t, "from synced", ci.isSynced)
		n, ok := cs.findObject(gvr, ns, name, "")
		if !ok {
			t.Fatalf("%s %s not found", gvr.Resource, name)
		}
		return n
	}
	keys := func(ks []informerKey) []string {
		var out []string
		for _, k := range ks {
			if !k.meta {
				t.Errorf("candidate %v is not metadata-only", k)
			}
			out = append(out, k.gvr.Resource)
		}
		return out
	}
	w := from(gvrWidgets, "ns", "w")
	// Widget's own group, minus widgets (a full informer runs).
	if got := keys(cs.ownedCandidates(context.Background(), w)); !reflect.DeepEqual(got, []string{"gadgets", "sprockets"}) {
		t.Fatalf("widget candidates %v", got)
	}
	// Denied kinds are skipped until listDeniedRetry.
	cs.markListDenied(gvrSprockets)
	if got := keys(cs.ownedCandidates(context.Background(), w)); !reflect.DeepEqual(got, []string{"gadgets"}) {
		t.Fatalf("widget candidates with sprockets denied %v", got)
	}
	// Built-in groups get no group candidates; core kinds never are candidates.
	d := from(gvrConfigMaps, "ns", "w-cfg")
	if got := cs.ownedCandidates(context.Background(), d); len(got) != 0 {
		t.Fatalf("configmap candidates %v", got)
	}
	if !customGroup("cert-manager.io") || !customGroup("cluster.x-k8s.io") || customGroup("apps") || customGroup("networking.k8s.io") || customGroup("") {
		t.Fatal("customGroup")
	}
}

// The graph's `owned` expansion reaches kinds nobody watched.
func TestGraphOwnedCandidates(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, ownedFixture()...)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.WatchGraph(ctx, &ketuiv1.WatchGraphRequest{Root: &ketuiv1.ResourceRef{
		Context: testCtx, Kind: kindRefOf("example.com", "Widget"), Namespace: "ns", Name: "w"}, Depth: 1})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.After(5 * time.Second)
	for {
		select {
		case g := <-ch:
			edges := graphEdges(g)
			if reflect.DeepEqual(edges, []string{"w1-owned->cmw", "w1-owned->g1", "w1-owned->s1"}) {
				return
			}
		case <-deadline:
			t.Fatal("graph never showed the owned Gadget and Sprocket")
		}
	}
}

func TestSummarizeMetadataOnly(t *testing.T) {
	ki := &kindInfo{gvr: gvrGadgets, gvk: gvrGadgets.GroupVersion().WithKind("Gadget"),
		kind: &ketuiv1.Kind{Group: "example.com", Version: "v1", Kind: "Gadget", Namespaced: true}}
	ctrl := true
	p := &metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{
		Namespace: "ns", Name: "g", UID: "g1", ResourceVersion: "7", CreationTimestamp: created,
		Labels:          map[string]string{"a": "b"},
		OwnerReferences: []metav1.OwnerReference{{APIVersion: "example.com/v1", Kind: "Widget", Name: "w", UID: "w1", Controller: &ctrl}},
	}}
	s, err := summarize(testCtx, ki, p)
	if err != nil {
		t.Fatal(err)
	}
	if s.GetRef().GetKind().GetKind() != "Gadget" || s.GetRef().GetNamespace() != "ns" || s.GetResourceVersion() != "7" ||
		s.GetLabels()["a"] != "b" || s.GetOwners()[0].GetKind().GetKind() != "Widget" || !s.GetOwners()[0].GetController() ||
		s.GetHealth() != hUnknown || s.GetFields()[colAge] == "" {
		t.Fatalf("summary %v", s)
	}
	full := &ketuiv1.Summary{Health: hOK, Fields: map[string]string{colAge: "x"}}
	if !summaryContentChanged(s, full) || summaryContentChanged(s, s) {
		t.Fatal("summaryContentChanged")
	}
}

// `owner` through a custom kind whose list is forbidden falls back to one cached GET.
func TestOwnerGetWhenListDenied(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, ownedFixture()...)
	e.fc.dyn.PrependReactor("list", "widgets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "example.com", Resource: "widgets"}, "", errors.New("rbac says no"))
	})
	cs := e.warm(t)
	from, ok := cs.findObject(gvrConfigMaps, "ns", "w-cfg", "")
	if !ok {
		t.Fatal("w-cfg not found")
	}
	leases := newLeaseSet(cs)
	defer leases.releaseAll()
	// Like runRelated: evaluate, lease what it needs, until settled.
	eval := func() []string {
		var got []string
		eventually(t, "owner settled", func() bool {
			r := cs.evalRelation(context.Background(), from, relOwner)
			leases.setDynamic(r.needs, r.soft...)
			got = nodeUIDs(r.members)
			return leases.synced() && len(got) > 0
		})
		return got
	}
	if got := eval(); !reflect.DeepEqual(got, []string{"w1"}) {
		t.Fatalf("owner = %v", got)
	}
	if !cs.listDenied(gvrWidgets) {
		t.Fatal("widgets list denial not remembered")
	}
	gets := 0
	for _, a := range e.fc.dyn.Actions() {
		if a.GetVerb() == "get" && a.GetResource() == gvrWidgets {
			gets++
		}
	}
	eval()
	after := 0
	for _, a := range e.fc.dyn.Actions() {
		if a.GetVerb() == "get" && a.GetResource() == gvrWidgets {
			after++
		}
	}
	if gets != 1 || after != 1 {
		t.Fatalf("owner GETs = %d then %d, want 1 (cached)", gets, after)
	}
}
