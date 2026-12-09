package server

import (
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

func testNode(name string, unschedulable bool) *corev1.Node {
	return &corev1.Node{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Node"},
		ObjectMeta: metav1.ObjectMeta{Name: name, UID: "uid-" + "node-" + "x"},
		Spec:       corev1.NodeSpec{Unschedulable: unschedulable},
	}
}

// podOn is a pod on a node, owned by a ReplicaSet (or a DaemonSet), optionally with emptyDir data.
func podOn(name, node, ownerKind string, emptyDir bool) *corev1.Pod {
	p := testPod(name, "main")
	p.Spec.NodeName = node
	p.Status.Phase = corev1.PodRunning
	t := true
	if ownerKind != "" {
		p.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: ownerKind, Name: "owner", UID: "owner-uid", Controller: &t}}
	}
	if emptyDir {
		p.Spec.Volumes = []corev1.Volume{{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}}
	}
	return p
}

func nodeRefOf(ctx, name string) *ketuiv1.ResourceRef {
	return &ketuiv1.ResourceRef{Context: ctx, Kind: &ketuiv1.KindRef{Version: "v1", Kind: "Node"}, Name: name}
}

func TestCordonUncordon(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testNode("n1", false)}, configYAML: "contexts:\n  ro: {readOnly: true}\n"})
	c := ketuiv1connect.NewNodeServiceClient(h.bearer(), h.http.URL)
	ctx := context.Background()
	unsched := func() bool {
		n, err := h.typed.CoreV1().Nodes().Get(ctx, "n1", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return n.Spec.Unschedulable
	}

	res, err := c.Cordon(ctx, connect.NewRequest(&ketuiv1.CordonRequest{Ref: nodeRefOf("dev", "n1"), Unschedulable: true}))
	if err != nil || !res.Msg.Changed || !unsched() {
		t.Fatalf("cordon: %v %v", res, err)
	}
	res, err = c.Cordon(ctx, connect.NewRequest(&ketuiv1.CordonRequest{Ref: nodeRefOf("dev", "n1"), Unschedulable: true}))
	if err != nil || res.Msg.Changed {
		t.Fatalf("cordon again must be a no-op: %v %v", res, err)
	}
	if _, err := c.Cordon(ctx, connect.NewRequest(&ketuiv1.CordonRequest{Ref: nodeRefOf("dev", "n1")})); err != nil || unsched() {
		t.Fatalf("uncordon: %v", err)
	}

	// Protection, unknown node, other kinds.
	if _, err := c.Cordon(ctx, connect.NewRequest(&ketuiv1.CordonRequest{Ref: nodeRefOf("ro", "n1"), Unschedulable: true})); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("read-only: %v", err)
	}
	if _, err := c.Cordon(ctx, connect.NewRequest(&ketuiv1.CordonRequest{Ref: nodeRefOf("prod-eu", "n1"), Unschedulable: true})); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("protected without the name: %v", err)
	}
	if _, err := c.Cordon(ctx, connect.NewRequest(&ketuiv1.CordonRequest{Ref: nodeRefOf("dev", "nope"), Unschedulable: true})); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("unknown node: %v", err)
	}
	pod := &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: "n1"}
	if _, err := c.Cordon(ctx, connect.NewRequest(&ketuiv1.CordonRequest{Ref: pod, Unschedulable: true})); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("a pod: %v", err)
	}
}

type drainResult struct {
	argv   []string
	stdout string
	stderr string
	exit   *ketuiv1.CommandExit
	err    error
}

func runDrainRPC(t *testing.T, c ketuiv1connect.NodeServiceClient, req *ketuiv1.DrainRequest) drainResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	stream, err := c.Drain(ctx, connect.NewRequest(req))
	if err != nil {
		return drainResult{err: err}
	}
	var r drainResult
	for stream.Receive() {
		switch e := stream.Msg().Event.(type) {
		case *ketuiv1.RunCommandEvent_Started:
			r.argv = e.Started.Argv
		case *ketuiv1.RunCommandEvent_Output:
			if e.Output.Stderr {
				r.stderr += e.Output.Text
			} else {
				r.stdout += e.Output.Text
			}
		case *ketuiv1.RunCommandEvent_Exit:
			r.exit = e.Exit
		}
	}
	r.err = stream.Err()
	return r
}

func TestDrain(t *testing.T) {
	// The fake clientset ignores field selectors: every pod here is on n1.
	h := newHarness(t, harnessOpts{objs: []runtime.Object{
		testNode("n1", false),
		podOn("web-1", "n1", "ReplicaSet", false),
		podOn("cache-1", "n1", "ReplicaSet", true),
		podOn("agent-1", "n1", "DaemonSet", false),
		&appsv1.DaemonSet{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DaemonSet"}, ObjectMeta: metav1.ObjectMeta{Name: "owner", Namespace: "default"}},
	}})
	c := ketuiv1connect.NewNodeServiceClient(h.bearer(), h.http.URL)
	ctx := context.Background()
	podExists := func(name string) bool {
		_, err := h.typed.CoreV1().Pods("default").Get(ctx, name, metav1.GetOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			t.Fatal(err)
		}
		return err == nil
	}

	// emptyDir data blocks the drain until allowed; nothing is evicted, the node stays cordoned.
	r := runDrainRPC(t, c, &ketuiv1.DrainRequest{Ref: nodeRefOf("dev", "n1")})
	if r.err != nil || r.exit == nil || r.exit.Code != 1 || !strings.Contains(r.exit.Error, "local storage") {
		t.Fatalf("blocked drain: %+v", r)
	}
	if !strings.Contains(r.stdout, "node/n1 cordoned") || !strings.Contains(r.stderr, "cannot drain node/n1") || !podExists("web-1") {
		t.Fatalf("blocked drain output: %+v", r)
	}
	if strings.Join(r.argv, " ") != "drain n1 --ignore-daemonsets --timeout=5m0s --context=dev" {
		t.Fatalf("argv = %v", r.argv)
	}

	r = runDrainRPC(t, c, &ketuiv1.DrainRequest{Ref: nodeRefOf("dev", "n1"), DeleteEmptydirData: true, GracePeriodSeconds: 10, TimeoutSeconds: 30})
	if r.err != nil || r.exit == nil || r.exit.Code != 0 || r.exit.Error != "" {
		t.Fatalf("drain: %+v", r)
	}
	for _, want := range []string{"node/n1 already cordoned", "evicting 2 pod(s)", "pod/web-1 deleted", "pod/cache-1 deleted", "node/n1 drained"} {
		if !strings.Contains(r.stdout, want) {
			t.Fatalf("stdout lacks %q:\n%s", want, r.stdout)
		}
	}
	if !strings.Contains(r.stderr, "WARNING: ignoring DaemonSet-managed Pods: default/agent-1") {
		t.Fatalf("stderr = %q", r.stderr)
	}
	if podExists("web-1") || podExists("cache-1") || !podExists("agent-1") {
		t.Fatal("web-1 and cache-1 must be gone, the DaemonSet pod kept")
	}
	if !strings.Contains(strings.Join(r.argv, " "), "--delete-emptydir-data --grace-period=10 --timeout=30s") {
		t.Fatalf("argv = %v", r.argv)
	}
}

func TestDrainProtection(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testNode("n1", false)}, configYAML: "contexts:\n  ro: {readOnly: true}\n"})
	c := ketuiv1connect.NewNodeServiceClient(h.bearer(), h.http.URL)
	if r := runDrainRPC(t, c, &ketuiv1.DrainRequest{Ref: nodeRefOf("ro", "n1")}); connect.CodeOf(r.err) != connect.CodePermissionDenied || r.argv != nil {
		t.Fatalf("read-only: %+v", r)
	}
	if r := runDrainRPC(t, c, &ketuiv1.DrainRequest{Ref: nodeRefOf("prod-eu", "n1"), ConfirmName: "n2"}); connect.CodeOf(r.err) != connect.CodeFailedPrecondition {
		t.Fatalf("protected, wrong name: %+v", r)
	}
	if r := runDrainRPC(t, c, &ketuiv1.DrainRequest{Ref: nodeRefOf("prod-eu", "n1"), ConfirmName: "n1"}); r.err != nil || r.exit.GetCode() != 0 {
		t.Fatalf("protected with the name: %+v", r)
	}
}
