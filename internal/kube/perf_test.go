//go:build perf

package kube

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	ketuiv1 "ketui/gen/ketui/v1"
)

// The perf tests open kinds on a simulated big cluster behind a slow link, as a user does. Run them
// alone, with `task perf`: they measure time.

// simCluster is an API server with many objects: HTTP/2 over TLS, gzip, one link shared by every
// response.
type simCluster struct {
	latency   time.Duration // before each response
	bandwidth int           // bytes per second, compressed
	groups    int           // API groups; each serves one custom kind, Thing
	crdBytes  int           // schema size of each CRD
	perObject time.Duration // server time to read and encode one object
	slowGroup time.Duration // one API group is served by an extension that answers this late
	workers   chan struct{} // requests the server works on at once; the others queue
	kinds     map[string]simKind

	mu     sync.Mutex
	bodies map[string][]byte // compressed, by request
	link   sync.Mutex
}

type simKind struct {
	apiVersion, kind string
	count, bytes     int // bytes of filler in each object
}

const simNamespaces = 50

func slowBigCluster() *simCluster {
	return &simCluster{
		latency: 80 * time.Millisecond, bandwidth: 2 << 20, groups: 60, crdBytes: 150_000,
		perObject: 300 * time.Microsecond, slowGroup: 5 * time.Second, workers: make(chan struct{}, 2),
		bodies: map[string][]byte{},
		kinds: map[string]simKind{
			"pods":                     {"v1", "Pod", 6000, 7000},
			"replicasets":              {"apps/v1", "ReplicaSet", 8000, 4000},
			"deployments":              {"apps/v1", "Deployment", 1500, 5000},
			"services":                 {"v1", "Service", 1500, 1500},
			"jobs":                     {"batch/v1", "Job", 3000, 4000},
			"events":                   {"v1", "Event", 8000, 800},
			"nodes":                    {"v1", "Node", 200, 15000},
			"ingresses":                {"networking.k8s.io/v1", "Ingress", 600, 2500},
			"secrets":                  {"v1", "Secret", 4000, 500},
			"configmaps":               {"v1", "ConfigMap", 4000, 500},
			"horizontalpodautoscalers": {"autoscaling/v2", "HorizontalPodAutoscaler", 800, 1500},
			"things":                   {"g7.io/v1", "Thing", 400, 2000},
		},
	}
}

// filler is n bytes of text that compresses about as well as manifests do.
func filler(seed, n int) string {
	var b strings.Builder
	x := uint32(seed)*2654435761 + 1
	for b.Len() < n {
		x = x*1664525 + 1013904223
		fmt.Fprintf(&b, "f:metadata/f:labels/k%04x: ", x>>18)
	}
	return b.String()[:n]
}

func (c *simCluster) object(resource string, k simKind, i int) map[string]any {
	return map[string]any{
		"apiVersion": k.apiVersion, "kind": k.kind,
		"metadata": map[string]any{
			"name": fmt.Sprintf("%s-%05d", resource, i/simNamespaces), "namespace": simNamespace(i % simNamespaces),
			"uid": fmt.Sprintf("%s-%d", resource, i), "resourceVersion": "1", "creationTimestamp": "2026-01-01T00:00:00Z",
			"annotations": map[string]any{"filler": filler(i, k.bytes)},
		},
	}
}

func simNamespace(i int) string { return fmt.Sprintf("team-%02d", i) }

// list answers a LIST in namespace and name order, with limit and continue.
func (c *simCluster) list(resource, ns string, limit, from int) map[string]any {
	k, ok := c.kinds[resource]
	if !ok {
		k = simKind{"v1", "Unknown", 0, 0}
	}
	items := []any{}
	meta := map[string]any{"resourceVersion": "9"}
	n := 0
	for s := 0; s < simNamespaces; s++ {
		if ns != "" && ns != simNamespace(s) {
			continue
		}
		for i := s; i < k.count; i += simNamespaces {
			if n++; n <= from {
				continue
			}
			if limit > 0 && len(items) == limit {
				meta["continue"] = strconv.Itoa(from + limit)
				total := k.count
				if ns != "" {
					total /= simNamespaces
				}
				meta["remainingItemCount"] = total - from - limit
				return map[string]any{"kind": k.kind + "List", "apiVersion": k.apiVersion, "metadata": meta, "items": items}
			}
			items = append(items, c.object(resource, k, i))
		}
	}
	return map[string]any{"kind": k.kind + "List", "apiVersion": k.apiVersion, "metadata": meta, "items": items}
}

func (c *simCluster) crd(i int) map[string]any {
	return map[string]any{
		"apiVersion": "apiextensions.k8s.io/v1", "kind": "CustomResourceDefinition",
		"metadata": map[string]any{"name": fmt.Sprintf("things.g%d.io", i), "uid": fmt.Sprintf("crd-%d", i)},
		"spec": map[string]any{
			"group": fmt.Sprintf("g%d.io", i), "names": map[string]any{"kind": "Thing", "plural": "things"},
			"versions": []any{map[string]any{"name": "v1", "schema": filler(i, c.crdBytes),
				"additionalPrinterColumns": []any{map[string]any{"name": "Phase", "type": "string", "jsonPath": ".kind"}}}},
		},
	}
}

func (c *simCluster) resources(gv string) map[string]any {
	verbs := []any{"get", "list", "watch"}
	res := []any{}
	if gv == "v1" {
		res = append(res, map[string]any{"name": "pods", "namespaced": true, "kind": "Pod", "verbs": verbs})
	} else {
		res = append(res, map[string]any{"name": "things", "namespaced": true, "kind": "Thing", "verbs": verbs})
	}
	return map[string]any{"kind": "APIResourceList", "apiVersion": "v1", "groupVersion": gv, "resources": res}
}

func (c *simCluster) answer(r *http.Request) (resource string, body any) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	switch {
	case r.URL.Path == "/api":
		return "discovery", map[string]any{"kind": "APIVersions", "versions": []any{"v1"}}
	case r.URL.Path == "/apis":
		groups := []any{}
		for i := range c.groups {
			gv := map[string]any{"groupVersion": fmt.Sprintf("g%d.io/v1", i), "version": "v1"}
			groups = append(groups, map[string]any{"name": fmt.Sprintf("g%d.io", i), "versions": []any{gv}, "preferredVersion": gv})
		}
		return "discovery", map[string]any{"kind": "APIGroupList", "apiVersion": "v1", "groups": groups}
	case r.URL.Path == "/api/v1", len(parts) == 3 && parts[0] == "apis":
		return "discovery", c.resources(strings.Join(parts[1:], "/"))
	}
	if i := strings.Index(r.URL.Path, "/customresourcedefinitions"); i >= 0 {
		if name, ok := strings.CutPrefix(r.URL.Path[i:], "/customresourcedefinitions/"); ok {
			n, _ := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(name, "things.g"), ".io"))
			return "crd", c.crd(n)
		}
		items := []any{}
		for i := range c.groups {
			items = append(items, c.crd(i))
		}
		return "crds", map[string]any{"kind": "CustomResourceDefinitionList", "apiVersion": "apiextensions.k8s.io/v1", "metadata": map[string]any{}, "items": items}
	}
	resource, ns := parts[len(parts)-1], ""
	if len(parts) > 3 && parts[len(parts)-3] == "namespaces" {
		ns = parts[len(parts)-2]
	}
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	from, _ := strconv.Atoi(q.Get("continue"))
	if q.Get("resourceVersion") == "0" {
		limit = 0 // served from the watch cache: the limit is ignored
	}
	list := c.list(resource, ns, limit, from)
	if strings.Contains(r.Header.Get("Accept"), "PartialObjectMetadataList") {
		list["kind"], list["apiVersion"] = "PartialObjectMetadataList", "meta.k8s.io/v1"
	}
	return resource, list
}

func (c *simCluster) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	q := r.URL.Query()
	if q.Get("watch") != "" {
		if q.Get("sendInitialEvents") != "" { // no streaming lists, as before Kubernetes 1.32
			w.WriteHeader(http.StatusUnprocessableEntity)
			fmt.Fprint(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Invalid","code":422}`)
			return
		}
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return
	}
	resource, body := c.body(r)
	time.Sleep(c.latency)
	c.work(r, resource)
	w.Header().Set("Content-Encoding", "gzip")
	_, _ = w.Write(body)
}

// work takes the server time of a request, waiting for a free worker first.
func (c *simCluster) work(r *http.Request, resource string) {
	if r.URL.Path == "/apis/g3.io/v1" {
		time.Sleep(c.slowGroup)
	}
	n := c.kinds[resource].count
	if strings.HasSuffix(r.URL.Path, "/customresourcedefinitions") {
		n = c.groups * 20 // large schemas
	}
	if strings.Contains(r.URL.Path, "/namespaces/") {
		n /= simNamespaces
	}
	q := r.URL.Query()
	if limit, _ := strconv.Atoi(q.Get("limit")); limit > 0 && q.Get("resourceVersion") != "0" {
		n = min(n, limit)
	}
	c.workers <- struct{}{}
	time.Sleep(time.Duration(n) * c.perObject)
	<-c.workers
}

// body is the compressed answer; warmUp fills the big ones beforehand.
func (c *simCluster) body(r *http.Request) (resource string, body []byte) {
	key := r.URL.Path + "?" + r.URL.RawQuery + r.Header.Get("Accept")
	resource, answer := "", any(nil)
	c.mu.Lock()
	defer c.mu.Unlock()
	if b, ok := c.bodies[key]; ok {
		parts := strings.Split(r.URL.Path, "/")
		return parts[len(parts)-1], b
	}
	resource, answer = c.answer(r)
	raw, _ := json.Marshal(answer)
	var b bytes.Buffer
	z, _ := gzip.NewWriterLevel(&b, gzip.BestSpeed)
	_, _ = z.Write(raw)
	_ = z.Close()
	c.bodies[key] = b.Bytes()
	return resource, b.Bytes()
}

// slowListener shares the cluster's bandwidth between its connections.
type slowListener struct {
	net.Listener
	c *simCluster
}

// slowConn sends through a buffer, as a socket does: what is in it goes before any later answer of
// the same connection.
type slowConn struct {
	net.Conn
	c      *simCluster
	mu     sync.Mutex
	cond   *sync.Cond
	queued []byte
	closed bool
}

const (
	sendBuffer = 4 << 20 // the usual maximum on Linux
	sendChunk  = 16 << 10
)

func (l slowListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	s := &slowConn{Conn: conn, c: l.c}
	s.cond = sync.NewCond(&s.mu)
	go s.drain()
	return s, nil
}

func (s *slowConn) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for !s.closed && len(s.queued) > 0 && len(s.queued)+len(p) > sendBuffer {
		s.cond.Wait()
	}
	if s.closed {
		return 0, net.ErrClosed
	}
	s.queued = append(s.queued, p...)
	s.cond.Broadcast()
	return len(p), nil
}

// drain sends the buffer over the link, taking turns with the other connections.
func (s *slowConn) drain() {
	for {
		s.mu.Lock()
		for len(s.queued) == 0 && !s.closed {
			s.cond.Wait()
		}
		if s.closed {
			s.mu.Unlock()
			return
		}
		chunk := s.queued[:min(len(s.queued), sendChunk)]
		s.queued = s.queued[len(chunk):]
		s.cond.Broadcast()
		s.mu.Unlock()
		s.c.link.Lock()
		time.Sleep(time.Duration(len(chunk)) * time.Second / time.Duration(s.c.bandwidth))
		s.c.link.Unlock()
		if _, err := s.Conn.Write(chunk); err != nil {
			_ = s.Close()
			return
		}
	}
}

func (s *slowConn) Close() error {
	s.mu.Lock()
	s.closed = true
	s.cond.Broadcast()
	s.mu.Unlock()
	return s.Conn.Close()
}

// open starts the cluster and a Manager on it.
func (c *simCluster) open(t *testing.T) *manager {
	t.Helper()
	srv := httptest.NewUnstartedServer(c)
	srv.Listener = slowListener{srv.Listener, c}
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(func() { srv.CloseClientConnections(); srv.Close() })
	kubeconfig := filepath.Join(t.TempDir(), "config")
	text := "apiVersion: v1\nkind: Config\ncurrent-context: sim\nclusters: [{name: c, cluster: {insecure-skip-tls-verify: true, server: \"" + srv.URL + "\"}}]\n" +
		"users: [{name: u, user: {}}]\ncontexts: [{name: sim, context: {cluster: c, user: u}}]\n"
	if err := os.WriteFile(kubeconfig, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := newManager(Options{Kubeconfig: kubeconfig}, deps{noWatch: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	return m
}

type opening struct {
	first, synced time.Duration
	early, rows   int
}

// openKind opens a kind and waits until it is SYNCED (or for `patience`).
func openKind(t *testing.T, m *manager, group, kind string, patience time.Duration, namespaces ...string) opening {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	at := time.Now()
	var o opening
	ch, err := m.Watch(ctx, &ketuiv1.WatchRequest{Context: "sim", Namespaces: namespaces,
		Selector: &ketuiv1.WatchRequest_Kind{Kind: &ketuiv1.KindSelector{Kind: kindRefOf(group, kind)}}})
	if err != nil {
		return o
	}
	for ev := range ch {
		if ev.Type == evAdded {
			if o.rows == 0 {
				o.first, o.early = time.Since(at), len(ev.Summaries)
			}
			o.rows += len(ev.Summaries)
		}
		if ev.Type == evSynced {
			o.synced = time.Since(at)
			break
		}
	}
	return o
}

// What a user should wait at most on the simulated cluster. Its slowest API group answers after 5s
// and its pods take 4s to list: waiting for either fails.
const (
	maxFirstRows = 1200 * time.Millisecond
	maxNamespace = 1500 * time.Millisecond
)

func TestPerfSwitchKind(t *testing.T) {
	for _, scope := range []struct {
		name       string
		namespaces []string
	}{{"one namespace", []string{"team-07"}}, {"all namespaces", nil}} {
		for _, k := range [][2]string{{"apps", "Deployment"}, {"", "Event"}, {"networking.k8s.io", "Ingress"}, {"", "Secret"}, {"g7.io", "Thing"}} {
			c := slowBigCluster()
			c.warmUp()
			t.Run(scope.name+"/"+k[1], func(t *testing.T) {
				m := c.open(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				go func() { _, _ = m.Kinds(ctx, "sim") }()
				go openKind(t, m, "", "Pod", time.Minute, scope.namespaces...)
				time.Sleep(time.Second)
				o := openKind(t, m, k[0], k[1], 15*time.Second, scope.namespaces...)
				if o.first == 0 || o.first > maxFirstRows {
					t.Errorf("first rows after %v, want at most %v", o.first, maxFirstRows)
				}
				if len(scope.namespaces) > 0 && o.synced > maxNamespace {
					t.Errorf("a namespace is complete after %v, want at most %v", o.synced, maxNamespace)
				}
				t.Logf("PERF %-15s %-10s first=%5dms (%d rows) synced=%5dms (%d rows)", scope.name, k[1], o.first.Milliseconds(), o.early, o.synced.Milliseconds(), o.rows)
			})
		}
	}
}

var warmBodies map[string][]byte

// warmUp prepares the big answers once for all the tests.
func (c *simCluster) warmUp() {
	if warmBodies == nil {
		for path, resource := range map[string]string{
			"/api/v1/": "pods services events nodes secrets configmaps", "/apis/apps/v1/": "replicasets deployments", "/apis/batch/v1/": "jobs",
			"/apis/networking.k8s.io/v1/": "ingresses",
		} {
			for _, res := range strings.Fields(resource) {
				accept := "application/json"
				if res == "secrets" || res == "configmaps" {
					accept = "application/vnd.kubernetes.protobuf;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1,application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1,application/json"
				}
				r := httptest.NewRequest("GET", path+res+"?limit=500&resourceVersion=0", nil)
				r.Header.Set("Accept", accept)
				c.body(r)
			}
		}
		r := httptest.NewRequest("GET", "/apis/apiextensions.k8s.io/v1/customresourcedefinitions", nil)
		r.Header.Set("Accept", "application/json")
		c.body(r)
		warmBodies = c.bodies
	}
	c.bodies = map[string][]byte{}
	for k, b := range warmBodies {
		c.bodies[k] = b
	}
}

// TestPerfFarCluster opens kinds on a cluster that takes long to answer anything: what counts is the
// number of requests made one after the other.
func TestPerfFarCluster(t *testing.T) {
	const rtt = 700 * time.Millisecond
	for _, k := range []struct {
		group, kind string
		prefetch    bool
		max         time.Duration
	}{
		{"apps", "Deployment", false, 2 * rtt},
		{"autoscaling", "HorizontalPodAutoscaler", false, 2 * rtt},
		{"autoscaling", "HorizontalPodAutoscaler", true, rtt / 4},
		{"g7.io", "Thing", false, 5 * rtt},
		{"g7.io", "Thing", true, rtt / 4},
	} {
		c := slowBigCluster()
		c.warmUp()
		c.latency = rtt
		t.Run(fmt.Sprintf("%s/prefetch=%v", k.kind, k.prefetch), func(t *testing.T) {
			m := c.open(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go func() { _, _ = m.Kinds(ctx, "sim") }()
			go openKind(t, m, "", "Pod", time.Minute, "team-07")
			time.Sleep(500 * time.Millisecond)
			if k.prefetch {
				if err := m.Prefetch("sim", []string{"team-07"}, []*ketuiv1.KindRef{kindRefOf(k.group, k.kind)}); err != nil {
					t.Fatal(err)
				}
			}
			time.Sleep(4 * time.Second)
			o := openKind(t, m, k.group, k.kind, 15*time.Second, "team-07")
			if o.first == 0 || o.first > k.max {
				t.Errorf("first rows after %v, want at most %v", o.first, k.max)
			}
			t.Logf("PERF far %-10s first=%5dms synced=%5dms prefetch=%v", k.kind, o.first.Milliseconds(), o.synced.Milliseconds(), k.prefetch)
		})
	}
}

// TestPerfBusyCluster opens a kind while the background keeps a small API server busy: its other
// kinds load, and the first rows of many kinds are prefetched.
func TestPerfBusyCluster(t *testing.T) {
	const maxFirst = 1200 * time.Millisecond
	var worst, total time.Duration
	n := 0
	for _, after := range []time.Duration{1000, 1500, 2000, 2500, 3000, 3500} {
		c := slowBigCluster()
		c.warmUp()
		c.workers = make(chan struct{}, 1)
		t.Run(fmt.Sprintf("after=%dms", after), func(t *testing.T) {
			m := c.open(t)
			go openKind(t, m, "", "Pod", 20*time.Second, "team-07")
			time.Sleep(300 * time.Millisecond)
			var kinds []*ketuiv1.KindRef
			for _, b := range builtins {
				if b.gvr != gvrIngresses {
					kinds = append(kinds, kindRefOf(b.gvr.Group, b.kind))
				}
			}
			if err := m.Prefetch("sim", nil, kinds); err != nil {
				t.Fatal(err)
			}
			time.Sleep(after*time.Millisecond - 300*time.Millisecond)
			o := openKind(t, m, "networking.k8s.io", "Ingress", 10*time.Second, "team-07")
			t.Logf("PERF busy Ingress first=%5dms", o.first.Milliseconds())
			if o.first == 0 {
				t.Error("no rows")
			}
			worst, total, n = max(worst, o.first), total+o.first, n+1
		})
	}
	t.Logf("PERF busy average=%dms worst=%dms", (total / time.Duration(max(n, 1))).Milliseconds(), worst.Milliseconds())
	if worst > maxFirst {
		t.Errorf("first rows after %v, want at most %v", worst, maxFirst)
	}
}

// TestPerfFullLimit opens a kind on a quick cluster while linked Panes and a Prefetch have used up
// the request limit of the Context.
func TestPerfFullLimit(t *testing.T) {
	const maxFirst = 400 * time.Millisecond
	c := slowBigCluster()
	c.warmUp()
	c.latency, c.perObject, c.bandwidth = 5*time.Millisecond, 10*time.Microsecond, 100<<20
	c.workers = make(chan struct{}, 16)
	m := c.open(t)
	go openKind(t, m, "", "Pod", 20*time.Second, "team-07")
	time.Sleep(time.Second)
	cs, err := m.ctxState("sim")
	if err != nil {
		t.Fatal(err)
	}
	var kinds []*ketuiv1.KindRef
	for _, b := range builtins {
		if b.gvr != gvrIngresses {
			kinds = append(kinds, kindRefOf(b.gvr.Group, b.kind))
		}
	}
	if err := m.Prefetch("sim", []string{"team-01", "team-02", "team-03"}, kinds); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	for _, b := range builtins[:20] { // what `owned` leases for one object
		cs.acquireKey(informerKey{gvr: b.gvr, meta: true})
	}
	time.Sleep(400 * time.Millisecond)
	o := openKind(t, m, "networking.k8s.io", "Ingress", 15*time.Second, "team-07")
	t.Logf("PERF full limit Ingress first=%5dms", o.first.Milliseconds())
	if o.first == 0 || o.first > maxFirst {
		t.Errorf("first rows after %v, want at most %v", o.first, maxFirst)
	}
}

// TestPerfFirstStart opens a kind while the pods of the whole cluster download over a slow link, as
// right after a start: their answer fills the socket's buffer.
func TestPerfFirstStart(t *testing.T) {
	const maxFirst, maxSynced = 800 * time.Millisecond, 2500 * time.Millisecond
	for _, namespaces := range [][]string{{"team-07"}, nil} {
		for _, after := range []time.Duration{1000, 2500, 4000} {
			c := slowBigCluster()
			c.warmUp()
			c.bandwidth = 1 << 20
			t.Run(fmt.Sprintf("namespaces=%d/after=%dms", len(namespaces), after), func(t *testing.T) {
				m := c.open(t)
				go openKind(t, m, "", "Pod", 20*time.Second, namespaces...)
				time.Sleep(after * time.Millisecond)
				o := openKind(t, m, "networking.k8s.io", "Ingress", 12*time.Second, namespaces...)
				t.Logf("PERF first start Ingress first=%5dms synced=%5dms (%d rows)", o.first.Milliseconds(), o.synced.Milliseconds(), o.rows)
				if o.first == 0 || o.first > maxFirst {
					t.Errorf("first rows after %v, want at most %v", o.first, maxFirst)
				}
				if o.synced == 0 || o.synced > maxSynced {
					t.Errorf("synced after %v, want at most %v", o.synced, maxSynced)
				}
			})
		}
	}
}
