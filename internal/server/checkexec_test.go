package server

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

func runningTestPod(name string, containers ...string) *corev1.Pod {
	p := testPod(name, containers...)
	p.Status.Phase = corev1.PodRunning
	for _, c := range containers {
		p.Status.ContainerStatuses = append(p.Status.ContainerStatuses, corev1.ContainerStatus{Name: c, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}})
	}
	return p
}

// allowExec makes SelfSubjectAccessReviews answer allowed (or denied with reason).
func allowExec(typed *fake.Clientset, allowed bool, reason string, seen *[]*authorizationv1.SelfSubjectAccessReview) {
	typed.PrependReactor("create", "selfsubjectaccessreviews", func(a clienttesting.Action) (bool, runtime.Object, error) {
		r := a.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview).DeepCopy()
		if seen != nil {
			*seen = append(*seen, r)
		}
		r.Status.Allowed, r.Status.Reason = allowed, reason
		return true, r, nil
	})
}

func podRef(ctx, name string) *ketuiv1.ResourceRef {
	return &ketuiv1.ResourceRef{Context: ctx, Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: name}
}

func TestCheckExec(t *testing.T) {
	pending := testPod("pending", "app")
	pending.Status.Phase = corev1.PodPending
	h := newHarness(t, harnessOpts{configYAML: protectionConfig, objs: []runtime.Object{runningTestPod("web", "app", "sidecar"), pending}})
	c := resClient(h)
	ctx := context.Background()
	check := func(ref *ketuiv1.ResourceRef, container string) *ketuiv1.CheckExecResponse {
		t.Helper()
		res, err := c.CheckExec(ctx, connect.NewRequest(&ketuiv1.CheckExecRequest{Ref: ref, Container: container}))
		if err != nil {
			t.Fatalf("CheckExec(%s): %v", ref.Name, err)
		}
		return res.Msg
	}
	var seen []*authorizationv1.SelfSubjectAccessReview
	allowExec(h.typed, true, "", &seen)
	for _, cl := range h.mgr.clients {
		if cl != h.clients {
			allowExec(cl.Typed.(*fake.Clientset), true, "", nil)
		}
	}

	t.Run("allowed", func(t *testing.T) {
		r := check(podRef("dev", "web"), "")
		if !r.Allowed || r.NeedsConfirmation || r.Reason != "" || strings.Join(r.Containers, ",") != "app,sidecar" {
			t.Fatalf("got %+v", r)
		}
		if len(seen) != 1 {
			t.Fatalf("SSAR calls: %d", len(seen))
		}
		ra := seen[0].Spec.ResourceAttributes
		if ra.Verb != "create" || ra.Resource != "pods" || ra.Subresource != "exec" || ra.Namespace != "default" {
			t.Fatalf("SSAR attributes: %+v", ra)
		}
	})
	t.Run("read-only", func(t *testing.T) {
		r := check(podRef("ro", "web"), "")
		if r.Allowed || r.Reason != "context is read-only" {
			t.Fatalf("got %+v", r)
		}
	})
	t.Run("protected needs confirmation, not FailedPrecondition", func(t *testing.T) {
		r := check(podRef("prod-eu", "web"), "app")
		if !r.Allowed || !r.NeedsConfirmation {
			t.Fatalf("got %+v", r)
		}
	})
	t.Run("pod not running", func(t *testing.T) {
		r := check(podRef("dev", "pending"), "")
		if r.Allowed || !strings.Contains(r.Reason, "not running") || len(r.Containers) != 1 {
			t.Fatalf("got %+v", r)
		}
	})
	t.Run("pod missing", func(t *testing.T) {
		r := check(podRef("dev", "nope"), "")
		if r.Allowed || !strings.Contains(r.Reason, "not found") {
			t.Fatalf("got %+v", r)
		}
	})
	t.Run("bad container", func(t *testing.T) {
		r := check(podRef("dev", "web"), "nope")
		if r.Allowed || !strings.Contains(r.Reason, `container "nope"`) {
			t.Fatalf("got %+v", r)
		}
	})
	t.Run("rbac denied", func(t *testing.T) {
		allowExec(h.typed, false, "no RBAC policy matched", nil)
		r := check(podRef("dev", "web"), "")
		if r.Allowed || !strings.Contains(r.Reason, "pods/exec") || !strings.Contains(r.Reason, "no RBAC policy matched") {
			t.Fatalf("got %+v", r)
		}
	})
	t.Run("not a pod", func(t *testing.T) {
		_, err := c.CheckExec(ctx, connect.NewRequest(&ketuiv1.CheckExecRequest{Ref: deployRef("dev")}))
		if codeOf(t, err) != connect.CodeInvalidArgument {
			t.Fatalf("got %v", err)
		}
	})
}

func TestSearchHandler(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.mgr.searchResults = []*ketuiv1.Summary{{Ref: podRef("dev", "web")}}
	res, err := resClient(h).Search(context.Background(), connect.NewRequest(&ketuiv1.SearchRequest{Context: "dev", Query: "we", Namespaces: []string{"default"}}))
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Msg.Summaries) != 1 || h.mgr.lastSearch.GetQuery() != "we" || h.mgr.lastSearch.GetNamespaces()[0] != "default" {
		t.Fatalf("got %v / %v", res.Msg, h.mgr.lastSearch)
	}
	if _, err := resClient(h).Search(context.Background(), connect.NewRequest(&ketuiv1.SearchRequest{Query: "x"})); codeOf(t, err) != connect.CodeInvalidArgument {
		t.Fatalf("missing context: %v", err)
	}
}
