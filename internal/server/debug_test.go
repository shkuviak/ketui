package server

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

// fakeKubelet gives every container without a status one: running, or ErrImagePull for images
// starting with "bad/". It stops with the test.
func fakeKubelet(t *testing.T, typed *fake.Clientset) {
	t.Helper()
	oldPoll := debugPollInterval
	debugPollInterval = 5 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	t.Cleanup(func() {
		cancel()
		<-done
		debugPollInterval = oldPoll
	})
	state := func(image string) corev1.ContainerState {
		if strings.HasPrefix(image, "bad/") {
			return corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ErrImagePull", Message: "pull access denied"}}
		}
		return corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}
	}
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			pods, _ := typed.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
			for i := range pods.Items {
				p := pods.Items[i].DeepCopy()
				changed := false
				for _, c := range p.Spec.EphemeralContainers {
					if !hasStatus(p.Status.EphemeralContainerStatuses, c.Name) {
						p.Status.EphemeralContainerStatuses = append(p.Status.EphemeralContainerStatuses, corev1.ContainerStatus{Name: c.Name, State: state(c.Image)})
						changed = true
					}
				}
				if p.Labels[DebugLabel] != "" {
					for _, c := range p.Spec.Containers {
						if !hasStatus(p.Status.ContainerStatuses, c.Name) {
							p.Status.Phase = corev1.PodRunning
							p.Status.ContainerStatuses = append(p.Status.ContainerStatuses, corev1.ContainerStatus{Name: c.Name, State: state(c.Image)})
							changed = true
						}
					}
				}
				if changed {
					_, _ = typed.CoreV1().Pods(p.Namespace).UpdateStatus(ctx, p, metav1.UpdateOptions{})
				}
			}
			time.Sleep(2 * time.Millisecond)
		}
	}()
}

func hasStatus(sts []corev1.ContainerStatus, name string) bool {
	for _, s := range sts {
		if s.Name == name {
			return true
		}
	}
	return false
}

func TestDebugPod(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{runningTestPod("api-1", "main", "side"), testPod("pending")}, configYAML: "contexts:\n  ro: {readOnly: true}\n"})
	fakeKubelet(t, h.typed)
	c := ketuiv1connect.NewDebugServiceClient(h.bearer(), h.http.URL)
	ctx := context.Background()

	res, err := c.Debug(ctx, connect.NewRequest(&ketuiv1.DebugRequest{Ref: podRef("dev", "api-1"), TargetContainer: "side"}))
	if err != nil {
		t.Fatal(err)
	}
	m := res.Msg
	if m.GetPod() != "api-1" || m.GetNamespace() != "default" || !strings.HasPrefix(m.GetContainer(), "debugger-") || m.GetThrowaway() {
		t.Fatalf("response %v", m)
	}
	pod, err := h.typed.CoreV1().Pods("default").Get(ctx, "api-1", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ecs := pod.Spec.EphemeralContainers
	if len(ecs) != 1 || ecs[0].Name != m.GetContainer() || ecs[0].Image != DefaultDebugImage || ecs[0].TargetContainerName != "side" || !ecs[0].Stdin || !ecs[0].TTY {
		t.Fatalf("ephemeral containers %+v", ecs)
	}

	// A second session gets its own container.
	res2, err := c.Debug(ctx, connect.NewRequest(&ketuiv1.DebugRequest{Ref: podRef("dev", "api-1"), Image: "nicolaka/netshoot"}))
	if err != nil {
		t.Fatal(err)
	}
	if res2.Msg.GetContainer() == m.GetContainer() {
		t.Fatal("container names must differ")
	}

	// An image that cannot be pulled fails with the kubelet's reason.
	_, err = c.Debug(ctx, connect.NewRequest(&ketuiv1.DebugRequest{Ref: podRef("dev", "api-1"), Image: "bad/image"}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "ErrImagePull") {
		t.Fatalf("bad image: %v", err)
	}

	cases := map[string]struct {
		req  *ketuiv1.DebugRequest
		code connect.Code
	}{
		"not running":    {&ketuiv1.DebugRequest{Ref: podRef("dev", "pending")}, connect.CodeFailedPrecondition},
		"unknown target": {&ketuiv1.DebugRequest{Ref: podRef("dev", "api-1"), TargetContainer: "nope"}, connect.CodeInvalidArgument},
		"unknown pod":    {&ketuiv1.DebugRequest{Ref: podRef("dev", "nope")}, connect.CodeNotFound},
		"read-only":      {&ketuiv1.DebugRequest{Ref: podRef("ro", "api-1")}, connect.CodePermissionDenied},
		"protected":      {&ketuiv1.DebugRequest{Ref: podRef("prod-eu", "api-1")}, connect.CodeFailedPrecondition},
		"other kind":     {&ketuiv1.DebugRequest{Ref: &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Group: "apps", Kind: "Deployment"}, Namespace: "default", Name: "api"}}, connect.CodeInvalidArgument},
	}
	for name, tc := range cases {
		if _, err := c.Debug(ctx, connect.NewRequest(tc.req)); connect.CodeOf(err) != tc.code {
			t.Errorf("%s: got %v, want %v", name, err, tc.code)
		}
	}
}

func TestDebugNode(t *testing.T) {
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "worker-1"}}
	fe := &fakeExecutor{}
	h := newHarness(t, harnessOpts{exec: fe.factory, objs: []runtime.Object{node, runningTestPod("keep", "main")}})
	fakeKubelet(t, h.typed)
	c := ketuiv1connect.NewDebugServiceClient(h.bearer(), h.http.URL)
	ctx := context.Background()

	res, err := c.Debug(ctx, connect.NewRequest(&ketuiv1.DebugRequest{Ref: nodeRefOf("dev", "worker-1"), Namespace: "default", Privileged: true}))
	if err != nil {
		t.Fatal(err)
	}
	m := res.Msg
	if !strings.HasPrefix(m.GetPod(), "node-debugger-worker-1-") || m.GetContainer() != "debugger" || !m.GetThrowaway() {
		t.Fatalf("response %v", m)
	}
	pod, err := h.typed.CoreV1().Pods("default").Get(ctx, m.GetPod(), metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	s := pod.Spec
	if s.NodeName != "worker-1" || !s.HostPID || !s.HostNetwork || !s.HostIPC || s.RestartPolicy != corev1.RestartPolicyNever ||
		len(s.Tolerations) != 1 || s.Tolerations[0].Operator != corev1.TolerationOpExists ||
		s.Volumes[0].HostPath.Path != "/" || s.Containers[0].VolumeMounts[0].MountPath != "/host" ||
		s.Containers[0].SecurityContext == nil || !*s.Containers[0].SecurityContext.Privileged {
		t.Fatalf("spec %+v", s)
	}

	// Attaching, then ending the session, deletes the throwaway pod.
	conn := dialExec(t, h, url.Values{"context": {"dev"}, "namespace": {"default"}, "pod": {m.GetPod()}, "container": {"debugger"}, "attach": {"1"}}, nil)
	send(t, conn, ChanStdin, "exit 0\n")
	if st := readStatus(t, conn); st.ExitCode != 0 {
		t.Fatalf("status %+v", st)
	}
	expectClosed(t, conn)
	fe.mu.Lock()
	if !fe.req.Attach || fe.req.Container != "debugger" {
		t.Fatalf("exec request %+v", fe.req)
	}
	fe.mu.Unlock()
	waitFor(t, "debug pod deleted", func() bool {
		_, err := h.typed.CoreV1().Pods("default").Get(ctx, m.GetPod(), metav1.GetOptions{})
		return apierrors.IsNotFound(err)
	})

	// Attaching to any other pod never deletes it.
	conn = dialExec(t, h, url.Values{"context": {"dev"}, "namespace": {"default"}, "pod": {"keep"}, "container": {"main"}, "attach": {"1"}}, nil)
	send(t, conn, ChanStdin, "exit 0\n")
	readStatus(t, conn)
	expectClosed(t, conn)
	if _, err := h.typed.CoreV1().Pods("default").Get(ctx, "keep", metav1.GetOptions{}); err != nil {
		t.Fatalf("keep was deleted: %v", err)
	}

	// A pod that cannot start is deleted, and the default namespace is "default".
	_, err = c.Debug(ctx, connect.NewRequest(&ketuiv1.DebugRequest{Ref: nodeRefOf("dev", "worker-1"), Image: "bad/image"}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("bad image: %v", err)
	}
	waitFor(t, "debug pod deleted", func() bool {
		pods, _ := h.typed.CoreV1().Pods("default").List(ctx, metav1.ListOptions{})
		for _, p := range pods.Items {
			if p.Labels[DebugLabel] != "" {
				return false
			}
		}
		return true
	})

	if _, err := c.Debug(ctx, connect.NewRequest(&ketuiv1.DebugRequest{Ref: nodeRefOf("dev", "nope")})); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("unknown node: %v", err)
	}
}

func TestNodeDebugName(t *testing.T) {
	if n := nodeDebugName("worker-1", "abcde"); n != "node-debugger-worker-1-abcde" {
		t.Fatal(n)
	}
	long := strings.Repeat("n", 80)
	if n := nodeDebugName(long, "abcde"); len(n) != maxPodName || !strings.HasSuffix(n, "-abcde") {
		t.Fatalf("%q (%d)", n, len(n))
	}
}

func TestDebugState(t *testing.T) {
	p := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p"}, Status: corev1.PodStatus{
		Conditions: []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Message: "0/3 nodes are available"}},
	}}
	if done, msg, err := debugState(p, "debugger", false); done || err != nil || !strings.Contains(msg, "0/3 nodes") {
		t.Fatalf("unscheduled: %v %q %v", done, msg, err)
	}
	p.Status.ContainerStatuses = []corev1.ContainerStatus{{Name: "debugger", State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 1, Reason: "Error"}}}}
	if _, _, err := debugState(p, "debugger", false); err == nil || !strings.Contains(err.Error(), "exited (code 1)") {
		t.Fatalf("terminated: %v", err)
	}
}
