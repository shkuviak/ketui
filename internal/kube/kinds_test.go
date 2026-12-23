package kube

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

func TestKindsFromDiscovery(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	kinds, err := e.m.Kinds(context.Background(), testCtx)
	if err != nil {
		t.Fatal(err)
	}
	byKind := map[string]*ketuiv1.Kind{}
	for _, k := range kinds {
		byKind[k.Group+"/"+k.Kind] = k
		if k.Resource == "pods/log" {
			t.Error("subresources must be skipped")
		}
	}
	pod := byKind["/Pod"]
	if pod == nil || !pod.Core || !pod.Namespaced || len(pod.Columns) != 6 || pod.Columns[0].Key != "ready" {
		t.Fatalf("bad Pod kind: %v", pod)
	}
	if pv := byKind["/PersistentVolume"]; pv == nil || pv.Core {
		t.Errorf("PersistentVolume must be a lazy kind: %v", pv)
	}
	if w := byKind["example.com/Widget"]; w == nil || len(w.Columns) != 1 {
		t.Fatalf("a custom kind only has its age before it is opened: %v", w)
	}
	_, w, err := e.m.ResolveKind(context.Background(), testCtx, kindRefOf("example.com", "Widget"))
	if err != nil {
		t.Fatal(err)
	}
	if w == nil || w.Core || w.Resource != "widgets" || w.ShortNames[0] != "wd" {
		t.Fatalf("bad Widget kind: %v", w)
	}
	var keys []string
	for _, c := range w.Columns {
		keys = append(keys, c.Key)
	}
	if len(keys) != 4 || keys[0] != "size" || keys[1] != "color" || keys[2] != "ports" || keys[3] != "age" {
		t.Errorf("Widget columns = %v", keys)
	}
	if byKind["apiextensions.k8s.io/CustomResourceDefinition"].Columns[0].Key != "age" {
		t.Error("kinds without typed columns get age")
	}
}

// Capabilities come from the kinds KETUI knows, plus scale wherever discovery lists a scale
// subresource, custom resources included.
func TestKindCapabilities(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	kinds, err := e.m.Kinds(context.Background(), testCtx)
	if err != nil {
		t.Fatal(err)
	}
	caps := map[string][]ketuiv1.Capability{}
	for _, k := range kinds {
		caps[k.Group+"/"+k.Kind] = k.Capabilities
	}
	has := func(kind string, c ketuiv1.Capability) bool {
		for _, x := range caps[kind] {
			if x == c {
				return true
			}
		}
		return false
	}
	cases := []struct {
		kind string
		cap  ketuiv1.Capability
		want bool
	}{
		{"/Pod", ketuiv1.Capability_CAPABILITY_EXEC, true},
		{"/Pod", ketuiv1.Capability_CAPABILITY_SCALE, false},
		{"apps/Deployment", ketuiv1.Capability_CAPABILITY_SCALE, true},
		{"apps/Deployment", ketuiv1.Capability_CAPABILITY_RESTART, true},
		{"apps/DaemonSet", ketuiv1.Capability_CAPABILITY_SCALE, false},
		{"example.com/Widget", ketuiv1.Capability_CAPABILITY_SCALE, true},
		{"example.com/Widget", ketuiv1.Capability_CAPABILITY_RESTART, false},
		{"/Node", ketuiv1.Capability_CAPABILITY_NODE_MAINTENANCE, true},
		{"batch/CronJob", ketuiv1.Capability_CAPABILITY_CRONJOB, true},
		{"networking.k8s.io/Ingress", ketuiv1.Capability_CAPABILITY_OPEN_URL, true},
		{"/ConfigMap", ketuiv1.Capability_CAPABILITY_LOGS, false},
	}
	for _, c := range cases {
		if got := has(c.kind, c.cap); got != c.want {
			t.Errorf("%s has %v = %v, want %v", c.kind, c.cap, got, c.want)
		}
	}
	if ki := builtinByGVK(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "StatefulSet"}); !slices.Contains(ki.kind.Capabilities, ketuiv1.Capability_CAPABILITY_SCALE) {
		t.Error("built-in StatefulSet must scale without discovery")
	}
}

func TestResolveKind(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	ctx := context.Background()
	cases := []struct {
		ref  *ketuiv1.KindRef
		want string
	}{
		{&ketuiv1.KindRef{Kind: "Pod"}, "/v1, Resource=pods"},
		{&ketuiv1.KindRef{Group: "apps", Kind: "deploy"}, "apps/v1, Resource=deployments"},
		{&ketuiv1.KindRef{Group: "apps", Kind: "deployments"}, "apps/v1, Resource=deployments"},
		{&ketuiv1.KindRef{Group: "example.com", Kind: "Widget"}, "example.com/v1, Resource=widgets"},
		{&ketuiv1.KindRef{Group: "apps", Version: "v1beta2", Kind: "Deployment"}, "apps/v1beta2, Resource=deployments"},
	}
	for _, c := range cases {
		gvr, k, err := e.m.ResolveKind(ctx, testCtx, c.ref)
		if err != nil {
			t.Fatalf("%v: %v", c.ref, err)
		}
		if gvr.String() != c.want || k.Version != gvr.Version {
			t.Errorf("%v: got %s (kind version %s), want %s", c.ref, gvr, k.Version, c.want)
		}
	}
	if _, _, err := e.m.ResolveKind(ctx, testCtx, &ketuiv1.KindRef{Kind: "Nope"}); !errors.Is(err, ErrKindNotFound) {
		t.Errorf("want ErrKindNotFound, got %v", err)
	}
	if _, _, err := e.m.ResolveKind(ctx, "missing", &ketuiv1.KindRef{Kind: "Pod"}); !errors.Is(err, ErrContextNotFound) {
		t.Errorf("want ErrContextNotFound, got %v", err)
	}
}

func TestRelationsList(t *testing.T) {
	m := &manager{}
	names := func(k *ketuiv1.KindRef) []string {
		var out []string
		for _, r := range m.Relations(k) {
			out = append(out, r.Name)
		}
		return out
	}
	eq := func(got []string, want ...string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("got %v want %v", got, want)
		}
		for i := range got {
			if got[i] != want[i] {
				t.Fatalf("got %v want %v", got, want)
			}
		}
	}
	eq(names(&ketuiv1.KindRef{Group: "apps", Kind: "Deployment"}), "pods", "configmaps", "secrets", "pvcs", "owner", "owned", "events")
	eq(names(&ketuiv1.KindRef{Kind: "Pod"}), "node", "services", "configmaps", "secrets", "pvcs", "owner", "owned", "events")
	eq(names(&ketuiv1.KindRef{Kind: "PersistentVolumeClaim"}), "pods", "pv", "owner", "owned", "events")
	eq(names(&ketuiv1.KindRef{Group: "example.com", Kind: "Widget"}), "owner", "owned", "events")
	for _, r := range m.Relations(&ketuiv1.KindRef{Kind: "Service"}) {
		if r.Name == "pods" && (r.Target.Kind != "Pod" || r.Title != "Pods") {
			t.Errorf("bad pods relation %v", r)
		}
		if r.Name == "owned" && r.Target != nil {
			t.Errorf("owned must have no target")
		}
	}
}

func TestContextsList(t *testing.T) {
	dir := t.TempDir()
	path := writeKubeconfig(t, dir, "alpha", "beta")
	m, err := newManager(Options{Kubeconfig: path}, deps{noWatch: true})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	ctxs := m.Contexts()
	if len(ctxs) != 2 || ctxs[0].Name != "alpha" || !ctxs[0].Current || ctxs[1].Current ||
		ctxs[0].Cluster != "c" || ctxs[0].User != "u" || ctxs[0].DefaultNamespace != "ns-alpha" ||
		ctxs[0].State != ketuiv1.ConnectionState_CONNECTION_STATE_UNSPECIFIED {
		t.Errorf("bad contexts %v", ctxs)
	}
	cl, err := m.Clients("alpha")
	if err != nil {
		t.Fatal(err)
	}
	if cl.Config.QPS != 20 || cl.Config.Burst != 40 || cl.Config.RateLimiter == nil || cl.Typed == nil || cl.Dynamic == nil || cl.Discovery == nil {
		t.Errorf("bad clients %+v", cl.Config)
	}
	again, _ := m.Clients("alpha")
	if again != cl {
		t.Error("clients must be built once per Context")
	}
	if _, err := m.Clients("nope"); !errors.Is(err, ErrContextNotFound) {
		t.Errorf("want ErrContextNotFound, got %v", err)
	}
}

// How far each search goes: only one for a kind that the user names runs discovery again.
func TestFindEffort(t *testing.T) {
	clock := newFakeClock()
	e := newTestEnv(t, clock, Options{})
	cs, err := e.m.ctxState(testCtx)
	if err != nil {
		t.Fatal(err)
	}
	widget, absent := kindRefOf("example.com", "Widget"), kindRefOf("example.com", "Nope")
	found := func(k *ketuiv1.KindRef, how effort) bool {
		t.Helper()
		_, err := cs.find(k, how)
		if err != nil && !errors.Is(err, ErrKindNotFound) {
			t.Fatal(err)
		}
		return err == nil
	}
	if !found(kindRefOf("apps", "Deployment"), knownOnly) {
		t.Error("a built-in kind is known")
	}
	if found(widget, knownOnly) || cs.cachedKinds() != nil {
		t.Error("knownOnly must not ask the cluster")
	}
	if !found(widget, askOnce) || !found(widget, knownOnly) {
		t.Error("askOnce finds a custom kind, which is then known")
	}
	if found(absent, askOnce) {
		t.Error("found an absent kind")
	}
	_, first := cs.kinds.last()
	if first.IsZero() {
		t.Fatal("an unknown kind takes a discovery")
	}
	clock.Advance(time.Second)
	if found(absent, askOnce) {
		t.Error("found an absent kind")
	}
	if _, at := cs.kinds.last(); !at.Equal(first) {
		t.Error("askOnce ran discovery again")
	}
	if found(absent, searchAgain) {
		t.Error("found an absent kind")
	}
	if _, at := cs.kinds.last(); !at.After(first) {
		t.Error("searchAgain didn't run discovery again")
	}
}
