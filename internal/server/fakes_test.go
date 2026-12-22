package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery/cached/memory"
	fakediscovery "k8s.io/client-go/discovery/fake"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/config"
	"ketui/internal/kube"
)

// fakeManager is a hand-written kube.Manager for handler tests.
type fakeManager struct {
	mu       sync.Mutex
	contexts []*ketuiv1.ContextInfo
	clients  map[string]*kube.Clients
	subs     []chan kube.ContextEvent
	// watchEvents is replayed by Watch (then the channel stays open until ctx is done).
	watchEvents []*ketuiv1.WatchEvent
	lastWatch   *ketuiv1.WatchRequest
	active      []string
	// searchResults is returned by Search.
	searchResults []*ketuiv1.Summary
	lastSearch    *ketuiv1.SearchRequest
	// problems is sent once by WatchProblems (or problemsErr returned).
	problems     []*ketuiv1.Problem
	problemsErr  error
	lastProblems *ketuiv1.WatchProblemsRequest
}

var _ kube.Manager = (*fakeManager)(nil)

// ContextKubeconfig returns a stub kubeconfig naming the Context.
func (f *fakeManager) ContextKubeconfig(name string) ([]byte, error) {
	return []byte("current-context: " + name + "\n"), nil
}

type kindEntry struct {
	gvr  schema.GroupVersionResource
	kind *ketuiv1.Kind
}

var fakeKinds = map[string]kindEntry{
	"apps/Deployment": {schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"},
		&ketuiv1.Kind{Group: "apps", Version: "v1", Kind: "Deployment", Resource: "deployments", Namespaced: true}},
	"/Pod": {schema.GroupVersionResource{Version: "v1", Resource: "pods"},
		&ketuiv1.Kind{Version: "v1", Kind: "Pod", Resource: "pods", Namespaced: true}},
	"/ConfigMap": {schema.GroupVersionResource{Version: "v1", Resource: "configmaps"},
		&ketuiv1.Kind{Version: "v1", Kind: "ConfigMap", Resource: "configmaps", Namespaced: true}},
	"/Node": {schema.GroupVersionResource{Version: "v1", Resource: "nodes"},
		&ketuiv1.Kind{Version: "v1", Kind: "Node", Resource: "nodes"}},
}

func (f *fakeManager) Contexts() []*ketuiv1.ContextInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.contexts
}

func (f *fakeManager) SubscribeContexts(ctx context.Context) <-chan kube.ContextEvent {
	ch := make(chan kube.ContextEvent, 1)
	f.mu.Lock()
	f.subs = append(f.subs, ch)
	f.mu.Unlock()
	return ch
}

func (f *fakeManager) emitContexts() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, ch := range f.subs {
		select {
		case ch <- kube.ContextEvent{}:
		default:
		}
	}
}

func (f *fakeManager) Clients(name string) (*kube.Clients, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if c, ok := f.clients[name]; ok {
		return c, nil
	}
	return nil, fmt.Errorf("context %q not found", name)
}

func (f *fakeManager) Kinds(context.Context, string) ([]*ketuiv1.Kind, error) {
	return f.BuiltinKinds(), nil
}

func (f *fakeManager) BuiltinKinds() []*ketuiv1.Kind {
	var out []*ketuiv1.Kind
	for _, k := range fakeKinds {
		out = append(out, k.kind)
	}
	return out
}

func (f *fakeManager) Namespaces(context.Context, string) ([]string, error) { return nil, nil }

func (f *fakeManager) Prefetch(string, []string, []*ketuiv1.KindRef) error { return nil }

func (f *fakeManager) ResolveKind(_ context.Context, _ string, k *ketuiv1.KindRef) (schema.GroupVersionResource, *ketuiv1.Kind, error) {
	e, ok := fakeKinds[k.GetGroup()+"/"+k.GetKind()]
	if !ok {
		return schema.GroupVersionResource{}, nil, fmt.Errorf("unknown kind %v", k)
	}
	return e.gvr, e.kind, nil
}

func (f *fakeManager) Relations(*ketuiv1.KindRef) []*ketuiv1.RelationInfo {
	return []*ketuiv1.RelationInfo{{Name: "pods", Title: "Pods"}}
}

func (f *fakeManager) Watch(ctx context.Context, req *ketuiv1.WatchRequest) (<-chan *ketuiv1.WatchEvent, error) {
	f.mu.Lock()
	f.lastWatch = req
	evs := f.watchEvents
	f.mu.Unlock()
	ch := make(chan *ketuiv1.WatchEvent)
	go func() {
		defer close(ch)
		for _, e := range evs {
			select {
			case ch <- e:
			case <-ctx.Done():
				return
			}
		}
		<-ctx.Done()
	}()
	return ch, nil
}

func (f *fakeManager) WatchGraph(ctx context.Context, _ *ketuiv1.WatchGraphRequest) (<-chan *ketuiv1.Graph, error) {
	ch := make(chan *ketuiv1.Graph, 1)
	ch <- &ketuiv1.Graph{RootUid: "root"}
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

func (f *fakeManager) WatchProblems(ctx context.Context, req *ketuiv1.WatchProblemsRequest) (<-chan *ketuiv1.WatchProblemsResponse, error) {
	f.mu.Lock()
	f.lastProblems = req
	ps := f.problems
	err := f.problemsErr
	f.mu.Unlock()
	if err != nil {
		return nil, err
	}
	ch := make(chan *ketuiv1.WatchProblemsResponse, 1)
	ch <- &ketuiv1.WatchProblemsResponse{Problems: ps}
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

func (f *fakeManager) Summarize(string, any) (*ketuiv1.Summary, error) {
	return &ketuiv1.Summary{}, nil
}
func (f *fakeManager) ActiveContexts() []string { return f.active }
func (f *fakeManager) Close()                   {}

// fakeClients builds kube.Clients backed by client-go fakes, seeded with objs.
func fakeClients(name string, objs ...runtime.Object) (*kube.Clients, *fake.Clientset, *dynamicfake.FakeDynamicClient) {
	typed := fake.NewSimpleClientset(objs...)
	listKinds := map[schema.GroupVersionResource]string{
		{Group: "metrics.k8s.io", Version: "v1beta1", Resource: "pods"}:  "PodMetricsList",
		{Group: "metrics.k8s.io", Version: "v1beta1", Resource: "nodes"}: "NodeMetricsList",
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme.Scheme, listKinds, objs...)
	fd := typed.Discovery().(*fakediscovery.FakeDiscovery)
	fd.Resources = []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true}}}}
	return &kube.Clients{
		Context:   name,
		Typed:     typed,
		Dynamic:   dyn,
		Discovery: memory.NewMemCacheClient(fd),
	}, typed, dyn
}

func testDeployment() *appsv1.Deployment {
	r := int32(2)
	return &appsv1.Deployment{
		TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "default", UID: "dep-uid", ResourceVersion: "7",
			ManagedFields: []metav1.ManagedFieldsEntry{{Manager: "kubectl"}}},
		Spec: appsv1.DeploymentSpec{
			Replicas: &r,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "api"}},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "api"}},
				Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "main", Image: "nginx"}}},
			},
		},
	}
}

func testPod(name string, containers ...string) *corev1.Pod {
	p := &corev1.Pod{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"},
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default", UID: types.UID("uid-" + name)},
	}
	for _, c := range containers {
		p.Spec.Containers = append(p.Spec.Containers, corev1.Container{Name: c, Image: "busybox"})
	}
	return p
}

// harness is a running test Backend.
type harness struct {
	t       *testing.T
	srv     *Server
	mgr     *fakeManager
	cfg     *config.Store
	http    *httptest.Server // TCP handler (with security)
	sock    *httptest.Server // socket handler (trusted)
	token   string
	clients *kube.Clients
	typed   *fake.Clientset
	dyn     *dynamicfake.FakeDynamicClient
}

type harnessOpts struct {
	configYAML   string
	commandsYAML string
	kubeconfig   string
	dev          bool
	objs         []runtime.Object
	exec         ExecutorFactory
	static       map[string]string
	pfDialer     PFDialer
	now          func() time.Time
}

func newHarness(t *testing.T, o harnessOpts) *harness {
	t.Helper()
	dir := t.TempDir()
	if o.configYAML != "" {
		writeTestFile(t, dir+"/"+config.ConfigFile, o.configYAML)
	}
	if o.commandsYAML != "" {
		writeTestFile(t, dir+"/"+config.CommandsFile, o.commandsYAML)
	}
	cfg, err := config.Open(dir, nil, config.WithRelations(kube.RelationNames()))
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, cfg: cfg, token: "s3cret-token"}
	contexts := []string{"dev", "prod-eu", "ro"}
	h.mgr = &fakeManager{clients: map[string]*kube.Clients{}}
	for _, c := range contexts {
		cl, typed, dyn := fakeClients(c, o.objs...)
		h.mgr.clients[c] = cl
		h.mgr.contexts = append(h.mgr.contexts, &ketuiv1.ContextInfo{Name: c, DefaultNamespace: "default"})
		if c == "dev" {
			h.clients, h.typed, h.dyn = cl, typed, dyn
		}
	}
	opts := Options{
		Manager:     h.mgr,
		Config:      cfg,
		Token:       h.token,
		Dev:         o.dev,
		Version:     "1.2.3",
		Protocol:    1,
		NewExecutor: o.exec,
		Kubeconfig:  o.kubeconfig,

		PortForwardDialer:  o.pfDialer,
		PortForwardBackoff: 10 * time.Millisecond,
		Now:                o.now,
	}
	if o.static != nil {
		opts.Static = mapFS(o.static)
	}
	h.srv = New(opts)
	h.http = httptest.NewUnstartedServer(nil)
	h.http.Config.Handler = h.srv.Handler()
	h.http.Start()
	h.srv.SetPort(portOf(h.http.URL))
	h.sock = httptest.NewServer(h.srv.SocketHandler())
	t.Cleanup(func() {
		h.srv.Close()
		h.http.Close()
		h.sock.Close()
	})
	return h
}

func portOf(u string) int {
	var p int
	_, _ = fmt.Sscanf(u[strings.LastIndex(u, ":")+1:], "%d", &p)
	return p
}

// bearer returns an http.Client that adds the session token.
func (h *harness) bearer() *http.Client {
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r = r.Clone(r.Context())
		r.Header.Set("Authorization", "Bearer "+h.token)
		return http.DefaultTransport.RoundTrip(r)
	})}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func (f *fakeManager) Search(_ context.Context, req *ketuiv1.SearchRequest) ([]*ketuiv1.Summary, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastSearch = req
	return f.searchResults, nil
}
