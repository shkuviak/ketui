package server

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
	"ketui/internal/kube"
)

// ---------- fake tunnels ----------

// fakeTunnel answers every forwarded connection with "<pod>:<port>\n" (or fails for port 9999).
type fakeTunnel struct {
	pod  string
	done chan struct{}
	once sync.Once
}

func (t *fakeTunnel) Forward(conn net.Conn, port int32) error {
	defer conn.Close()
	if port == 9999 {
		return errors.New("connection refused")
	}
	_, err := fmt.Fprintf(conn, "%s:%d\n", t.pod, port)
	return err
}

func (t *fakeTunnel) Done() <-chan struct{} { return t.done }
func (t *fakeTunnel) Close() error {
	t.once.Do(func() { close(t.done) })
	return nil
}

// fakePFDialer records dials and can refuse pods.
type fakePFDialer struct {
	mu      sync.Mutex
	dials   []string
	tunnels map[string]*fakeTunnel // last tunnel per pod
	refuse  map[string]error
}

func newFakePFDialer() *fakePFDialer {
	return &fakePFDialer{tunnels: map[string]*fakeTunnel{}, refuse: map[string]error{}}
}

func (d *fakePFDialer) dial(_ context.Context, _ *kube.Clients, _ string, pod string) (PFTunnel, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.dials = append(d.dials, pod)
	if err := d.refuse[pod]; err != nil {
		return nil, err
	}
	t := &fakeTunnel{pod: pod, done: make(chan struct{})}
	d.tunnels[pod] = t
	return t, nil
}

func (d *fakePFDialer) tunnel(pod string) *fakeTunnel {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.tunnels[pod]
}

func (d *fakePFDialer) setRefuse(pod string, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.refuse[pod] = err
}

// ---------- fixtures ----------

func readyPod(name string, lbls map[string]string, ports ...corev1.ContainerPort) *corev1.Pod {
	p := runningTestPod(name, "app")
	p.Labels = lbls
	p.Spec.Containers[0].Ports = ports
	p.Status.Conditions = []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}}
	return p
}

func notReady(p *corev1.Pod) *corev1.Pod {
	p.Status.Conditions = []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse}}
	return p
}

func testService(name string, selector map[string]string, ports ...corev1.ServicePort) *corev1.Service {
	return &corev1.Service{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default", UID: types.UID("svc-" + name)},
		Spec:       corev1.ServiceSpec{Selector: selector, Ports: ports},
	}
}

func cport(name string, n int32) corev1.ContainerPort {
	return corev1.ContainerPort{Name: name, ContainerPort: n, Protocol: corev1.ProtocolTCP}
}

func refOf(ctx, group, kind, name string) *ketuiv1.ResourceRef {
	return &ketuiv1.ResourceRef{Context: ctx, Kind: &ketuiv1.KindRef{Group: group, Kind: kind}, Namespace: "default", Name: name}
}

func pfClient(h *harness) ketuiv1connect.PortForwardServiceClient {
	return ketuiv1connect.NewPortForwardServiceClient(h.bearer(), h.http.URL)
}

// pfRBAC answers every SelfSubjectAccessReview of every Context (one reactor, toggled, so it
// can change while sessions use the fake clients).
type pfRBAC struct {
	mu    sync.Mutex
	allow bool
	seen  []*authorizationv1.SelfSubjectAccessReview
}

func (r *pfRBAC) set(allow bool) {
	r.mu.Lock()
	r.allow = allow
	r.mu.Unlock()
}

func (r *pfRBAC) reviews() []*authorizationv1.SelfSubjectAccessReview {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]*authorizationv1.SelfSubjectAccessReview(nil), r.seen...)
}

func pfHarness(t *testing.T, objs ...runtime.Object) (*harness, *fakePFDialer, *pfRBAC) {
	d := newFakePFDialer()
	h := newHarness(t, harnessOpts{configYAML: protectionConfig, objs: objs, pfDialer: d.dial})
	rbac := &pfRBAC{allow: true}
	for _, cl := range h.mgr.clients {
		cl.Typed.(*fake.Clientset).PrependReactor("create", "selfsubjectaccessreviews", func(a clienttesting.Action) (bool, runtime.Object, error) {
			r := a.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview).DeepCopy()
			rbac.mu.Lock()
			defer rbac.mu.Unlock()
			rbac.seen = append(rbac.seen, r)
			r.Status.Allowed = rbac.allow
			return true, r, nil
		})
	}
	return h, d, rbac
}

// get connects to a local port and returns the fake pod's answer ("pod:port").
func get(t *testing.T, port int32) string {
	t.Helper()
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if err != nil {
		t.Fatalf("dial %d: %v", port, err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatalf("read %d: %v", port, err)
	}
	return strings.TrimSpace(line)
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func listPF(h *harness) []*ketuiv1.PortForward { return h.srv.pf.list("") }

func pfByID(h *harness, id string) *ketuiv1.PortForward {
	for _, p := range listPF(h) {
		if p.Id == id {
			return p
		}
	}
	return nil
}

// ---------- resolution ----------

func TestPortForwardResolve(t *testing.T) {
	web := map[string]string{"app": "web"}
	svcNamed := testService("web-named", web, corev1.ServicePort{Name: "http", Port: 80, TargetPort: intstr.FromString("http")})
	svcNum := testService("web-num", web, corev1.ServicePort{Name: "http", Port: 80, TargetPort: intstr.FromInt32(8081)}, corev1.ServicePort{Name: "dns", Port: 53, Protocol: corev1.ProtocolUDP})
	svcSame := testService("web-same", web, corev1.ServicePort{Port: 7000})
	svcNone := testService("nobody", map[string]string{"app": "none"}, corev1.ServicePort{Port: 80})
	svcNoSel := testService("external", nil, corev1.ServicePort{Port: 80})
	h, _, _ := pfHarness(t,
		notReady(readyPod("web-a", web, cport("http", 8080))),
		readyPod("web-b", web, cport("http", 8080), cport("metrics", 9090)),
		readyPod("web-c", web, cport("http", 8080)),
		svcNamed, svcNum, svcSame, svcNone, svcNoSel,
	)
	h.mgr.watchEvents = []*ketuiv1.WatchEvent{
		{Type: ketuiv1.WatchEvent_TYPE_ADDED, Summaries: []*ketuiv1.Summary{
			{Ref: refOf("dev", "", "Pod", "web-a")}, {Ref: refOf("dev", "", "Pod", "web-c")}, {Ref: refOf("dev", "", "Pod", "web-b")},
		}},
		{Type: ketuiv1.WatchEvent_TYPE_SYNCED},
	}
	ctx := context.Background()
	cases := []struct {
		name     string
		ref      *ketuiv1.ResourceRef
		spec     pfPortSpec
		wantPod  string
		wantPort int32
		wantName string
		wantCode connect.Code
	}{
		{"pod by number", refOf("dev", "", "Pod", "web-a"), pfPortSpec{number: 9090}, "web-a", 9090, "", 0},
		{"pod by name", refOf("dev", "", "Pod", "web-b"), pfPortSpec{name: "metrics"}, "web-b", 9090, "metrics", 0},
		{"pod unknown port name", refOf("dev", "", "Pod", "web-b"), pfPortSpec{name: "grpc"}, "", 0, "", connect.CodeInvalidArgument},
		{"pod missing", refOf("dev", "", "Pod", "gone"), pfPortSpec{number: 80}, "", 0, "", connect.CodeNotFound},
		{"service named targetPort, first ready pod", refOf("dev", "", "Service", "web-named"), pfPortSpec{number: 80}, "web-b", 8080, "http", 0},
		{"service port by name", refOf("dev", "", "Service", "web-num"), pfPortSpec{name: "http"}, "web-b", 8081, "http", 0},
		{"service targetPort defaults to port", refOf("dev", "", "Service", "web-same"), pfPortSpec{number: 7000}, "web-b", 7000, "", 0},
		{"service UDP port", refOf("dev", "", "Service", "web-num"), pfPortSpec{number: 53}, "", 0, "", connect.CodeInvalidArgument},
		{"service unknown port", refOf("dev", "", "Service", "web-num"), pfPortSpec{number: 443}, "", 0, "", connect.CodeInvalidArgument},
		{"service without ready pod", refOf("dev", "", "Service", "nobody"), pfPortSpec{number: 80}, "", 0, "", connect.CodeFailedPrecondition},
		{"service without selector", refOf("dev", "", "Service", "external"), pfPortSpec{number: 80}, "", 0, "", connect.CodeFailedPrecondition},
		{"workload: first ready pod of its pods relation", refOf("dev", "apps", "Deployment", "web"), pfPortSpec{name: "http"}, "web-b", 8080, "http", 0},
	}
	cl := h.clients
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			kind, err := pfKindOf(c.ref.Kind)
			if err != nil {
				t.Fatal(err)
			}
			r, err := h.srv.pfResolve(ctx, cl, c.ref, kind, c.spec)
			if c.wantCode != 0 {
				if connect.CodeOf(err) != c.wantCode {
					t.Fatalf("err = %v, want code %v", err, c.wantCode)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if r.pod.Name != c.wantPod || r.remotePort != c.wantPort || r.portName != c.wantName {
				t.Fatalf("got pod %s port %d name %q", r.pod.Name, r.remotePort, r.portName)
			}
		})
	}
	if _, err := pfKindOf(&ketuiv1.KindRef{Kind: "ConfigMap"}); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("ConfigMap: %v", err)
	}
	if h.mgr.lastWatch.GetRelated().GetRelation() != "pods" {
		t.Fatalf("workload pods not read through the pods Relation: %v", h.mgr.lastWatch)
	}
}

// ---------- start / stop / watch ----------

func TestPortForwardStartWatchStop(t *testing.T) {
	h, d, rbac := pfHarness(t, readyPod("web-a", map[string]string{"app": "web"}, cport("http", 8080)))
	c := pfClient(h)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	stream, err := c.WatchPortForwards(ctx, connect.NewRequest(&ketuiv1.WatchPortForwardsRequest{Context: "dev"}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() || len(stream.Msg().PortForwards) != 0 {
		t.Fatalf("first list: %v %v", stream.Msg(), stream.Err())
	}

	res, err := c.StartPortForward(ctx, connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Pod", "web-a"), RemotePortName: "http"}))
	if err != nil {
		t.Fatal(err)
	}
	pf := res.Msg
	if pf.State != ketuiv1.PortForward_STATE_ACTIVE || pf.Pod != "web-a" || pf.RemotePort != 8080 || pf.PortName != "http" || pf.LocalPort == 0 {
		t.Fatalf("started: %+v", pf)
	}
	if pf.Address != fmt.Sprintf("127.0.0.1:%d", pf.LocalPort) || pf.Url != "http://"+pf.Address {
		t.Fatalf("address: %s %s", pf.Address, pf.Url)
	}
	seen := rbac.reviews()
	if len(seen) != 1 || seen[0].Spec.ResourceAttributes.Subresource != "portforward" || seen[0].Spec.ResourceAttributes.Verb != "create" {
		t.Fatalf("SSAR: %+v", seen)
	}
	if got := get(t, pf.LocalPort); got != "web-a:8080" {
		t.Fatalf("forwarded to %q", got)
	}
	if h.srv.ActivePortForwards() != 1 {
		t.Fatalf("active = %d", h.srv.ActivePortForwards())
	}

	// The stream sends the new list, then the counters (≤ 1/s).
	waitList := func(pred func([]*ketuiv1.PortForward) bool) {
		t.Helper()
		for stream.Receive() {
			if pred(stream.Msg().PortForwards) {
				return
			}
		}
		t.Fatalf("stream ended: %v", stream.Err())
	}
	waitList(func(l []*ketuiv1.PortForward) bool { return len(l) == 1 && l[0].Id == pf.Id })
	waitList(func(l []*ketuiv1.PortForward) bool { return len(l) == 1 && l[0].Connections == 1 && l[0].BytesIn > 0 })

	// A failing connection is reported on the session without ending it.
	if _, err := c.StopPortForward(ctx, connect.NewRequest(&ketuiv1.StopPortForwardRequest{Id: "nope"})); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("stop unknown: %v", err)
	}
	if _, err := c.StopPortForward(ctx, connect.NewRequest(&ketuiv1.StopPortForwardRequest{Id: pf.Id})); err != nil {
		t.Fatal(err)
	}
	waitList(func(l []*ketuiv1.PortForward) bool { return len(l) == 0 })
	if _, err := net.DialTimeout("tcp", pf.Address, time.Second); err == nil {
		t.Fatal("local port still open after stop")
	}
	select {
	case <-d.tunnel("web-a").done:
	default:
		t.Fatal("tunnel not closed after stop")
	}
}

func TestPortForwardLocalPortAndErrors(t *testing.T) {
	h, d, _ := pfHarness(t, readyPod("web-a", nil, cport("http", 8080)))
	c := pfClient(h)
	ctx := context.Background()

	// A taken local port is refused clearly.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	busy := int32(ln.Addr().(*net.TCPAddr).Port)
	_, err = c.StartPortForward(ctx, connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Pod", "web-a"), RemotePort: 8080, LocalPort: busy}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "already in use") {
		t.Fatalf("busy port: %v", err)
	}

	// The dial failing fails the start, and nothing is left behind.
	d.setRefuse("web-a", errors.New("upgrade failed"))
	_, err = c.StartPortForward(ctx, connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Pod", "web-a"), RemotePort: 8080}))
	if connect.CodeOf(err) != connect.CodeUnavailable || !strings.Contains(err.Error(), "upgrade failed") {
		t.Fatalf("dial error: %v", err)
	}
	if len(listPF(h)) != 0 {
		t.Fatalf("leftover: %v", listPF(h))
	}
	d.setRefuse("web-a", nil)

	// A connection error from the pod side shows on the session, which stays ACTIVE.
	res, err := c.StartPortForward(ctx, connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Pod", "web-a"), RemotePort: 9999}))
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.Dial("tcp", res.Msg.Address)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	waitFor(t, "connection error", func() bool { p := pfByID(h, res.Msg.Id); return p != nil && p.Error == "connection refused" })
	if p := pfByID(h, res.Msg.Id); p.State != ketuiv1.PortForward_STATE_ACTIVE {
		t.Fatalf("state %v", p.State)
	}

	// Invalid requests.
	for _, req := range []*ketuiv1.StartPortForwardRequest{
		{Ref: refOf("dev", "", "Pod", "web-a")},
		{Ref: refOf("dev", "", "ConfigMap", "cfg"), RemotePort: 80},
		{Ref: refOf("dev", "", "Pod", "web-a"), RemotePort: 80, LocalPort: 70000},
	} {
		if _, err := c.StartPortForward(ctx, connect.NewRequest(req)); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("%v: %v", req, err)
		}
	}
}

func TestPortForwardServiceReconnects(t *testing.T) {
	web := map[string]string{"app": "web"}
	svc := testService("web", web, corev1.ServicePort{Name: "http", Port: 80, TargetPort: intstr.FromString("http")})
	h, d, _ := pfHarness(t, readyPod("web-a", web, cport("http", 8080)), readyPod("web-b", web, cport("http", 8081)), svc)
	c := pfClient(h)
	ctx := context.Background()
	res, err := c.StartPortForward(ctx, connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Service", "web"), RemotePort: 80}))
	if err != nil {
		t.Fatal(err)
	}
	pf := res.Msg
	if pf.Pod != "web-a" || pf.RemotePort != 8080 || pf.ServicePort != 80 {
		t.Fatalf("started: %+v", pf)
	}
	if got := get(t, pf.LocalPort); got != "web-a:8080" {
		t.Fatalf("got %q", got)
	}

	// The pod goes away: the Service re-resolves to the other ready pod, same local port.
	d.setRefuse("web-b", errors.New("not yet"))
	if err := h.typed.CoreV1().Pods("default").Delete(ctx, "web-a", metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "RECONNECTING", func() bool {
		p := pfByID(h, pf.Id)
		return p.State == ketuiv1.PortForward_STATE_RECONNECTING && p.Error != ""
	})
	d.setRefuse("web-b", nil)
	waitFor(t, "ACTIVE on web-b", func() bool {
		p := pfByID(h, pf.Id)
		return p.State == ketuiv1.PortForward_STATE_ACTIVE && p.Pod == "web-b"
	})
	p := pfByID(h, pf.Id)
	if p.LocalPort != pf.LocalPort || p.RemotePort != 8081 || p.Error != "" {
		t.Fatalf("after reconnect: %+v", p)
	}
	if got := get(t, pf.LocalPort); got != "web-b:8081" {
		t.Fatalf("got %q", got)
	}

	// A lost tunnel (pod still there) reconnects too.
	_ = d.tunnel("web-b").Close()
	waitFor(t, "a new tunnel", func() bool { tn := d.tunnel("web-b"); return tn != nil && !isClosed(tn.done) })
	waitFor(t, "ACTIVE again", func() bool { return pfByID(h, pf.Id).State == ketuiv1.PortForward_STATE_ACTIVE })
	if got := get(t, pf.LocalPort); got != "web-b:8081" {
		t.Fatalf("got %q", got)
	}
}

func isClosed(ch chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func TestPortForwardPodTargetFails(t *testing.T) {
	h, d, _ := pfHarness(t, readyPod("web-a", nil, cport("http", 8080)))
	c := pfClient(h)
	ctx := context.Background()
	res, err := c.StartPortForward(ctx, connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Pod", "web-a"), RemotePort: 8080, LocalPort: 0}))
	if err != nil {
		t.Fatal(err)
	}
	if err := h.typed.CoreV1().Pods("default").Delete(ctx, "web-a", metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "FAILED", func() bool { return pfByID(h, res.Msg.Id).State == ketuiv1.PortForward_STATE_FAILED })
	p := pfByID(h, res.Msg.Id)
	if !strings.Contains(p.Error, `pod "web-a" was deleted`) {
		t.Fatalf("error = %q", p.Error)
	}
	if !isClosed(d.tunnel("web-a").done) {
		t.Fatal("tunnel not closed")
	}
	waitFor(t, "listener closed", func() bool {
		conn, err := net.DialTimeout("tcp", p.Address, time.Second)
		if err == nil {
			conn.Close()
		}
		return err != nil
	})
	if h.srv.ActivePortForwards() != 0 {
		t.Fatal("a FAILED port-forward counts as active")
	}
	// Kept in the list until removed.
	if _, err := c.StopPortForward(ctx, connect.NewRequest(&ketuiv1.StopPortForwardRequest{Id: p.Id})); err != nil {
		t.Fatal(err)
	}
	if len(listPF(h)) != 0 {
		t.Fatal("not removed")
	}
}

func TestPortForwardProtectionAndRBAC(t *testing.T) {
	h, _, rbac := pfHarness(t, readyPod("web-a", nil, cport("http", 8080)))
	c := pfClient(h)
	ctx := context.Background()
	start := func(ctxName, confirm string) error {
		_, err := c.StartPortForward(ctx, connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf(ctxName, "", "Pod", "web-a"), RemotePort: 8080, ConfirmName: confirm}))
		return err
	}
	if err := start("ro", "web-a"); connect.CodeOf(err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), "read-only") {
		t.Fatalf("read-only: %v", err)
	}
	if err := start("prod-eu", ""); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("protected without confirmation: %v", err)
	}
	if err := start("prod-eu", "web-a"); err != nil {
		t.Fatalf("protected with confirmation: %v", err)
	}

	rbac.set(false)
	err := start("dev", "")
	if connect.CodeOf(err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), "pods/portforward") {
		t.Fatalf("RBAC: %v", err)
	}

	// The pre-flight reports the same without enforcing.
	check := func(ctxName string, ref *ketuiv1.ResourceRef) *ketuiv1.CheckPortForwardResponse {
		t.Helper()
		ref.Context = ctxName
		res, err := c.CheckPortForward(ctx, connect.NewRequest(&ketuiv1.CheckPortForwardRequest{Ref: ref}))
		if err != nil {
			t.Fatal(err)
		}
		return res.Msg
	}
	if r := check("ro", refOf("", "", "Pod", "web-a")); r.Allowed || r.Reason != "context is read-only" {
		t.Fatalf("check ro: %+v", r)
	}
	if r := check("dev", refOf("", "", "Pod", "web-a")); r.Allowed || !strings.Contains(r.Reason, "pods/portforward") || len(r.Ports) != 1 {
		t.Fatalf("check RBAC: %+v", r)
	}
	rbac.set(true)
	if r := check("prod-eu", refOf("", "", "Pod", "web-a")); !r.Allowed || !r.NeedsConfirmation || r.Pod != "web-a" || r.Ports[0].Port != 8080 || r.Ports[0].Name != "http" {
		t.Fatalf("check prod-eu: %+v", r)
	}
	if r := check("dev", refOf("", "", "Pod", "missing")); r.Allowed || !strings.Contains(r.Reason, "not found") {
		t.Fatalf("check missing: %+v", r)
	}
}

func TestCheckPortForwardServicePorts(t *testing.T) {
	web := map[string]string{"app": "web"}
	svc := testService("web", web,
		corev1.ServicePort{Name: "http", Port: 80, TargetPort: intstr.FromString("http")},
		corev1.ServicePort{Name: "admin", Port: 9000},
	)
	h, _, _ := pfHarness(t, readyPod("web-a", web, cport("http", 8080)), svc)
	res, err := pfClient(h).CheckPortForward(context.Background(), connect.NewRequest(&ketuiv1.CheckPortForwardRequest{Ref: refOf("dev", "", "Service", "web")}))
	if err != nil {
		t.Fatal(err)
	}
	r := res.Msg
	if !r.Allowed || r.Pod != "web-a" || len(r.Ports) != 2 {
		t.Fatalf("%+v", r)
	}
	if p := r.Ports[0]; p.Port != 80 || p.TargetPort != 8080 || p.TargetPortName != "http" || p.Protocol != "TCP" {
		t.Fatalf("named target port: %+v", p)
	}
	if p := r.Ports[1]; p.Port != 9000 || p.TargetPort != 9000 {
		t.Fatalf("default target port: %+v", p)
	}
}

func TestPortForwardCloseStopsAll(t *testing.T) {
	h, d, _ := pfHarness(t, readyPod("web-a", nil, cport("http", 8080)))
	res, err := pfClient(h).StartPortForward(context.Background(), connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Pod", "web-a"), RemotePort: 8080}))
	if err != nil {
		t.Fatal(err)
	}
	h.srv.Close()
	if len(listPF(h)) != 0 || h.srv.ActivePortForwards() != 0 {
		t.Fatal("sessions left after Close")
	}
	if !isClosed(d.tunnel("web-a").done) {
		t.Fatal("tunnel left open")
	}
	if _, err := net.DialTimeout("tcp", res.Msg.Address, time.Second); err == nil {
		t.Fatal("listener left open")
	}
	_, err = pfClient(h).StartPortForward(context.Background(), connect.NewRequest(&ketuiv1.StartPortForwardRequest{Ref: refOf("dev", "", "Pod", "web-a"), RemotePort: 8080}))
	if connect.CodeOf(err) != connect.CodeUnavailable {
		t.Fatalf("start after Close: %v", err)
	}
}
