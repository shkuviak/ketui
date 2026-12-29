package kube

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery/cached/memory"
	fakediscovery "k8s.io/client-go/discovery/fake"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	kubefake "k8s.io/client-go/kubernetes/fake"
	metadatafake "k8s.io/client-go/metadata/fake"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

// ---------- fake clock ----------

type fakeClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*fakeTimer
}

type fakeTimer struct {
	c    *fakeClock
	at   time.Time
	f    func()
	done bool
}

func newFakeClock() *fakeClock { return &fakeClock{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)} }

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, f func()) Timer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{c: c, at: c.now.Add(d), f: f}
	c.timers = append(c.timers, t)
	return t
}

func (t *fakeTimer) Stop() bool {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	was := !t.done
	t.done = true
	return was
}

// Advance moves time forward, running every timer that becomes due (synchronously, in order).
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	target := c.now.Add(d)
	c.mu.Unlock()
	for {
		c.mu.Lock()
		var due *fakeTimer
		for _, t := range c.timers {
			if !t.done && !t.at.After(target) && (due == nil || t.at.Before(due.at)) {
				due = t
			}
		}
		if due == nil {
			c.now = target
			c.mu.Unlock()
			return
		}
		due.done = true
		if due.at.After(c.now) {
			c.now = due.at
		}
		c.mu.Unlock()
		due.f()
	}
}

// ---------- fake cluster ----------

const testCtx = "test"

var (
	gvrWidgets = schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}
	// More custom kinds for `owned` candidates: gadgets and sprockets share Widget's group, things
	// live in another group.
	gvrGadgets   = schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "gadgets"}
	gvrSprockets = schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "sprockets"}
	gvrThings    = schema.GroupVersionResource{Group: "other.io", Version: "v1", Resource: "things"}
)

// extraCustomKinds are the custom kinds of the fake cluster besides Widget.
var extraCustomKinds = map[schema.GroupVersionResource]string{
	gvrGadgets: "Gadget", gvrSprockets: "Sprocket", gvrThings: "Thing",
	gvrHTTPRoutes: "HTTPRoute", gvrGRPCRoutes: "GRPCRoute", gvrTLSRoutes: "TLSRoute",
	gvrGateways: "Gateway", gvrListenerSets: "ListenerSet", gvrBackendTLSPolicies: "BackendTLSPolicy",
	gvrSecurityPolicies: "SecurityPolicy", gvrBackendTrafficPolicies: "BackendTrafficPolicy", gvrClientTrafficPolicies: "ClientTrafficPolicy",
	// EnvoyExtensionPolicy is left out: a kind this cluster doesn't have.
}

func gatewayGVR(group, version, resource string) schema.GroupVersionResource {
	return schema.GroupVersionResource{Group: group, Version: version, Resource: resource}
}

var (
	gvrHTTPRoutes             = gatewayGVR(gatewayGroup, "v1", "httproutes")
	gvrGRPCRoutes             = gatewayGVR(gatewayGroup, "v1", "grpcroutes")
	gvrTLSRoutes              = gatewayGVR(gatewayGroup, "v1alpha2", "tlsroutes") // not the version of its group
	gvrGateways               = gatewayGVR(gatewayGroup, "v1", "gateways")
	gvrListenerSets           = gatewayGVR(gatewayGroup, "v1", "listenersets")
	gvrBackendTLSPolicies     = gatewayGVR(gatewayGroup, "v1alpha3", "backendtlspolicies")
	gvrSecurityPolicies       = gatewayGVR(envoyGroup, "v1alpha1", "securitypolicies")
	gvrBackendTrafficPolicies = gatewayGVR(envoyGroup, "v1alpha1", "backendtrafficpolicies")
	gvrClientTrafficPolicies  = gatewayGVR(envoyGroup, "v1alpha1", "clienttrafficpolicies")
)

type fakeCluster struct {
	dyn  *dynamicfake.FakeDynamicClient
	meta *metadatafake.FakeMetadataClient
	disc *fakediscovery.FakeDiscovery
}

func listKinds() map[schema.GroupVersionResource]string {
	m := map[schema.GroupVersionResource]string{
		gvrWidgets: "WidgetList",
		gvrCRDs:    "CustomResourceDefinitionList",
	}
	for gvr, k := range extraCustomKinds {
		m[gvr] = k + "List"
	}
	for _, b := range builtins {
		m[b.gvr] = b.kind + "List"
	}
	return m
}

func discoveryResources() []*metav1.APIResourceList {
	byGV := map[string]*metav1.APIResourceList{}
	add := func(gv schema.GroupVersion, r metav1.APIResource) {
		l := byGV[gv.String()]
		if l == nil {
			l = &metav1.APIResourceList{GroupVersion: gv.String()}
			byGV[gv.String()] = l
		}
		l.APIResources = append(l.APIResources, r)
	}
	verbs := metav1.Verbs{"get", "list", "watch", "create", "update", "patch", "delete"}
	for _, b := range builtins {
		add(b.gvr.GroupVersion(), metav1.APIResource{Name: b.gvr.Resource, Kind: b.kind, Namespaced: b.namespaced, ShortNames: b.short, Verbs: verbs})
	}
	add(gvrPods.GroupVersion(), metav1.APIResource{Name: "pods/log", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}})
	add(gvrDeployments.GroupVersion(), metav1.APIResource{Name: "deployments/scale", Kind: "Scale", Group: "autoscaling", Version: "v1", Namespaced: true, Verbs: metav1.Verbs{"get", "patch", "update"}})
	add(gvrWidgets.GroupVersion(), metav1.APIResource{Name: "widgets/scale", Kind: "Scale", Group: "autoscaling", Version: "v1", Namespaced: true, Verbs: metav1.Verbs{"get", "patch", "update"}})
	add(gvrWidgets.GroupVersion(), metav1.APIResource{Name: "widgets", Kind: "Widget", Namespaced: true, ShortNames: []string{"wd"}, Verbs: verbs})
	for gvr, k := range extraCustomKinds {
		add(gvr.GroupVersion(), metav1.APIResource{Name: gvr.Resource, Kind: k, Namespaced: true, Verbs: verbs})
	}
	add(gvrCRDs.GroupVersion(), metav1.APIResource{Name: "customresourcedefinitions", Kind: "CustomResourceDefinition", ShortNames: []string{"crd"}, Verbs: verbs})
	var out []*metav1.APIResourceList
	keys := make([]string, 0, len(byGV))
	for k := range byGV {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		out = append(out, byGV[k])
	}
	return out
}

func widgetCRD() *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apiextensions.k8s.io/v1",
		"kind":       "CustomResourceDefinition",
		"metadata":   map[string]any{"name": "widgets.example.com", "uid": "crd-widgets"},
		"spec": map[string]any{
			"group": "example.com",
			"names": map[string]any{"kind": "Widget", "plural": "widgets"},
			"scope": "Namespaced",
			"versions": []any{map[string]any{
				"name": "v1",
				"additionalPrinterColumns": []any{
					map[string]any{"name": "Size", "type": "integer", "jsonPath": ".spec.size"},
					map[string]any{"name": "Color", "type": "string", "jsonPath": ".spec.color", "priority": int64(1)},
					map[string]any{"name": "Ports", "type": "string", "jsonPath": ".spec.ports[*].port"},
					map[string]any{"name": "Age", "type": "date", "jsonPath": ".metadata.creationTimestamp"},
				},
			}},
		},
	}}
}

// newFakeCluster builds fake clients. The metadataOnly kinds go to the metadata client only, everything else to
// the dynamic client and (as metadata, for metadata-only `owned` candidates) the metadata client.
func newFakeCluster(t *testing.T, objs ...runtime.Object) *fakeCluster {
	t.Helper()
	var dynObjs, metaObjs []runtime.Object
	var gateways []*unstructured.Unstructured // the fake client would file them under "gatewaies"
	dynObjs = append(dynObjs, widgetCRD())
	for _, o := range objs {
		u := mustUnstructured(t, o)
		metaObjs = append(metaObjs, objectMeta(u))
		switch gvr := gvrOfKind(t, u.GroupVersionKind()); {
		case gvr == gvrGateways:
			gateways = append(gateways, u)
		case !metadataOnly[gvr]:
			dynObjs = append(dynObjs, u)
		}
	}
	ms := metadatafake.NewTestScheme()
	if err := metav1.AddMetaToScheme(ms); err != nil {
		t.Fatal(err)
	}
	disc := &fakediscovery.FakeDiscovery{Fake: &clienttesting.Fake{Resources: discoveryResources()}}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds(), dynObjs...)
	for _, g := range gateways {
		if err := dyn.Tracker().Create(gvrGateways, g, g.GetNamespace()); err != nil {
			t.Fatal(err)
		}
	}
	return &fakeCluster{
		dyn:  dyn,
		meta: metadatafake.NewSimpleMetadataClient(ms, metaObjs...),
		disc: disc,
	}
}

func secretMeta(u *unstructured.Unstructured) *metav1.PartialObjectMetadata {
	p := objectMeta(u)
	p.APIVersion, p.Kind = "v1", "Secret"
	return p
}

func objectMeta(u *unstructured.Unstructured) *metav1.PartialObjectMetadata {
	p := &metav1.PartialObjectMetadata{TypeMeta: metav1.TypeMeta{APIVersion: u.GetAPIVersion(), Kind: u.GetKind()}}
	p.Name, p.Namespace, p.UID, p.Labels = u.GetName(), u.GetNamespace(), u.GetUID(), u.GetLabels()
	p.ResourceVersion = u.GetResourceVersion()
	p.CreationTimestamp = u.GetCreationTimestamp()
	p.OwnerReferences = u.GetOwnerReferences()
	return p
}

func (fc *fakeCluster) factory(name string) (*ctxClients, error) {
	return &ctxClients{
		pub: &Clients{
			Context:   name,
			Typed:     kubefake.NewSimpleClientset(),
			Dynamic:   fc.dyn,
			Discovery: memory.NewMemCacheClient(fc.disc),
		},
		meta:   fc.meta,
		direct: fc.disc,
		bulk:   bulkClients{dynamic: fc.dyn, meta: fc.meta},
	}, nil
}

func writeKubeconfig(t *testing.T, dir string, contexts ...string) string {
	t.Helper()
	content := "apiVersion: v1\nkind: Config\ncurrent-context: " + contexts[0] + "\nclusters:\n- name: c\n  cluster:\n    server: https://127.0.0.1:1\nusers:\n- name: u\n  user:\n    token: x\ncontexts:\n"
	for _, c := range contexts {
		content += "- name: " + c + "\n  context:\n    cluster: c\n    user: u\n    namespace: ns-" + c + "\n"
	}
	p := filepath.Join(dir, "config")
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, p); err != nil {
		t.Fatal(err)
	}
	return p
}

type testEnv struct {
	m     *manager
	fc    *fakeCluster
	clock Clock
}

func newTestEnv(t *testing.T, clock Clock, opts Options, objs ...runtime.Object) *testEnv {
	t.Helper()
	fc := newFakeCluster(t, objs...)
	opts.Kubeconfig = writeKubeconfig(t, t.TempDir(), testCtx)
	m, err := newManager(opts, deps{clock: clock, newClients: fc.factory, noWatch: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	return &testEnv{m: m, fc: fc, clock: clock}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// warm makes the test Context warm (one acquire) and waits until its core informers synced.
func (e *testEnv) warm(t *testing.T) *ctxState {
	t.Helper()
	cs, err := e.m.ctxState(testCtx)
	if err != nil {
		t.Fatal(err)
	}
	if err := cs.acquire(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cs.release)
	eventually(t, "core informers synced", func() bool {
		cs.mu.Lock()
		defer cs.mu.Unlock()
		if cs.large == largeUnknown {
			return false
		}
		for _, ci := range cs.informers {
			if ci.core && !ci.isSynced() {
				return false
			}
		}
		return true
	})
	return cs
}

func (e *testEnv) create(t *testing.T, obj runtime.Object) *unstructured.Unstructured {
	t.Helper()
	u := mustUnstructured(t, obj)
	gvr := gvrOfKind(t, u.GroupVersionKind())
	if metadataOnly[gvr] {
		if _, err := e.fc.meta.Resource(gvr).Namespace(u.GetNamespace()).(metadatafake.MetadataClient).CreateFake(objectMeta(u), metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		return u
	}
	out, err := e.fc.dyn.Resource(gvr).Namespace(u.GetNamespace()).Create(context.Background(), u, metav1.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func (e *testEnv) update(t *testing.T, obj runtime.Object) {
	t.Helper()
	u := mustUnstructured(t, obj)
	gvr := gvrOfKind(t, u.GroupVersionKind())
	if _, err := e.fc.dyn.Resource(gvr).Namespace(u.GetNamespace()).Update(context.Background(), u, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
}

func (e *testEnv) delete(t *testing.T, gvr schema.GroupVersionResource, ns, name string) {
	t.Helper()
	if err := e.fc.dyn.Resource(gvr).Namespace(ns).Delete(context.Background(), name, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
}

func gvrOfKind(t *testing.T, gvk schema.GroupVersionKind) schema.GroupVersionResource {
	t.Helper()
	if gvk.Kind == "Widget" {
		return gvrWidgets
	}
	for gvr, k := range extraCustomKinds {
		if k == gvk.Kind {
			return gvr
		}
	}
	if b := builtinByGVK(gvk); b != nil {
		return b.gvr
	}
	t.Fatalf("unknown kind %v", gvk)
	return schema.GroupVersionResource{}
}

// ---------- object builders ----------

var created = metav1.NewTime(time.Date(2025, 6, 1, 12, 0, 0, 0, time.UTC))

func mustUnstructured(t *testing.T, obj runtime.Object) *unstructured.Unstructured {
	t.Helper()
	u, err := toUnstructured(obj)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func om(ns, name string, uid string) metav1.ObjectMeta {
	return metav1.ObjectMeta{Namespace: ns, Name: name, UID: types.UID(uid), CreationTimestamp: created, ResourceVersion: "1"}
}

func ownedBy(o metav1.ObjectMeta, apiVersion, kind, name, uid string) metav1.ObjectMeta {
	ctrl := true
	o.OwnerReferences = append(o.OwnerReferences, metav1.OwnerReference{APIVersion: apiVersion, Kind: kind, Name: name, UID: types.UID(uid), Controller: &ctrl})
	return o
}

func withLabels(o metav1.ObjectMeta, kv ...string) metav1.ObjectMeta {
	if o.Labels == nil {
		o.Labels = map[string]string{}
	}
	for i := 0; i+1 < len(kv); i += 2 {
		o.Labels[kv[i]] = kv[i+1]
	}
	return o
}

func runningPod(meta metav1.ObjectMeta, node string) *corev1.Pod {
	return &corev1.Pod{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"},
		ObjectMeta: meta,
		Spec:       corev1.PodSpec{NodeName: node, Containers: []corev1.Container{{Name: "app", Image: "nginx"}}},
		Status: corev1.PodStatus{
			Phase: corev1.PodRunning, PodIP: "10.0.0.1",
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", Ready: true, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}},
		},
	}
}

func deployment(meta metav1.ObjectMeta, replicas, ready int32) *appsv1.Deployment {
	return &appsv1.Deployment{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: meta,
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": meta.Name}},
		},
		Status: appsv1.DeploymentStatus{Replicas: replicas, ReadyReplicas: ready, UpdatedReplicas: replicas, AvailableReplicas: ready},
	}
}

func replicaSet(meta metav1.ObjectMeta, replicas int32) *appsv1.ReplicaSet {
	return &appsv1.ReplicaSet{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "ReplicaSet"},
		ObjectMeta: meta,
		Spec:       appsv1.ReplicaSetSpec{Replicas: &replicas},
		Status:     appsv1.ReplicaSetStatus{Replicas: replicas, ReadyReplicas: replicas},
	}
}

func service(meta metav1.ObjectMeta, selector map[string]string) *corev1.Service {
	return &corev1.Service{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: meta,
		Spec:       corev1.ServiceSpec{Selector: selector, ClusterIP: "10.96.0.10", Type: corev1.ServiceTypeClusterIP},
	}
}

func nodeObj(name, uid string, ready bool) *corev1.Node {
	st := corev1.ConditionTrue
	if !ready {
		st = corev1.ConditionFalse
	}
	return &corev1.Node{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Node"},
		ObjectMeta: om("", name, uid),
		Status:     corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: st}}},
	}
}

func configMap(meta metav1.ObjectMeta) *corev1.ConfigMap {
	return &corev1.ConfigMap{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"}, ObjectMeta: meta, Data: map[string]string{"a": "1", "b": "2"}}
}

func secret(meta metav1.ObjectMeta) *corev1.Secret {
	return &corev1.Secret{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"}, ObjectMeta: meta, Data: map[string][]byte{"password": []byte("hunter2")}}
}

func pvc(meta metav1.ObjectMeta, phase corev1.PersistentVolumeClaimPhase, volume string) *corev1.PersistentVolumeClaim {
	return &corev1.PersistentVolumeClaim{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolumeClaim"},
		ObjectMeta: meta,
		Spec:       corev1.PersistentVolumeClaimSpec{VolumeName: volume},
		Status:     corev1.PersistentVolumeClaimStatus{Phase: phase},
	}
}

func pv(name, uid string) *corev1.PersistentVolume {
	return &corev1.PersistentVolume{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolume"},
		ObjectMeta: om("", name, uid),
		Status:     corev1.PersistentVolumeStatus{Phase: corev1.VolumeBound},
	}
}

func event(meta metav1.ObjectMeta, typ, reason string, involved corev1.ObjectReference) *corev1.Event {
	return &corev1.Event{
		TypeMeta:       metav1.TypeMeta{APIVersion: "v1", Kind: "Event"},
		ObjectMeta:     meta,
		Type:           typ,
		Reason:         reason,
		Message:        "something happened",
		Count:          3,
		LastTimestamp:  created,
		InvolvedObject: involved,
	}
}

func job(meta metav1.ObjectMeta) *batchv1.Job {
	return &batchv1.Job{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"}, ObjectMeta: meta}
}

func cronJob(meta metav1.ObjectMeta) *batchv1.CronJob {
	return &batchv1.CronJob{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJob"}, ObjectMeta: meta, Spec: batchv1.CronJobSpec{Schedule: "*/5 * * * *"}}
}

func widget(meta metav1.ObjectMeta, ready string) *unstructured.Unstructured {
	u := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "example.com/v1",
		"kind":       "Widget",
		"spec":       map[string]any{"size": int64(3), "color": "blue", "ports": []any{map[string]any{"port": int64(80)}, map[string]any{"port": int64(443)}}},
	}}
	u.SetNamespace(meta.Namespace)
	u.SetName(meta.Name)
	u.SetUID(meta.UID)
	u.SetCreationTimestamp(meta.CreationTimestamp)
	u.SetResourceVersion(meta.ResourceVersion)
	u.SetOwnerReferences(meta.OwnerReferences)
	if ready != "" {
		u.Object["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": ready, "reason": "Because"}}}
	}
	return u
}

// customObj builds a custom resource of one of extraCustomKinds (or Widget) with a Ready condition.
func customObj(gvr schema.GroupVersionResource, kind string, meta metav1.ObjectMeta, ready string) *unstructured.Unstructured {
	u := widget(meta, ready)
	u.SetAPIVersion(gvr.GroupVersion().String())
	u.SetKind(kind)
	u.SetLabels(meta.Labels)
	delete(u.Object, "spec")
	return u
}

func uids(sums []*ketuiv1.Summary) []string {
	var out []string
	for _, s := range sums {
		out = append(out, s.GetRef().GetUid())
	}
	sort.Strings(out)
	return out
}

func nodeUIDs(ns []node) []string {
	var out []string
	for _, n := range ns {
		out = append(out, string(n.uid()))
	}
	sort.Strings(out)
	return out
}

func kindRefOf(group, kind string) *ketuiv1.KindRef {
	return &ketuiv1.KindRef{Group: group, Kind: kind}
}

// settleRelation evaluates a Relation as a Watch does, until all it reads is loaded.
func settleRelation(t *testing.T, cs *ctxState, from *ketuiv1.ResourceRef, rel string) relResult {
	t.Helper()
	ki, err := cs.resolve(context.Background(), from.GetKind())
	if err != nil {
		t.Fatal(err)
	}
	l, err := newLive(context.Background(), cs.m, cs)
	if err != nil {
		t.Fatal(err)
	}
	defer l.end()
	l.leases.addFixed(cs.acquireKind(ki, ""))
	var r relResult
	eventually(t, from.GetKind().GetKind()+" "+rel, func() bool {
		n, ok := cs.findObject(ki.gvr, from.GetNamespace(), from.GetName(), "")
		if !ok {
			return false
		}
		return l.read(func() reads {
			r = cs.evalRelation(l.ctx, n, rel)
			return r.reads
		}) == allLoaded
	})
	return r
}
