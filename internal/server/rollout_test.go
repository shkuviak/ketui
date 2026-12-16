package server

import (
	"context"
	"encoding/json"
	"testing"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"

	ketuiv1 "ketui/gen/ketui/v1"
)

// A Deployment at revision 3 (nginx:3) with the ReplicaSets of revisions 1–3, plus another
// Deployment's ReplicaSet with the same labels, which isn't part of its history.
func rolloutObjects() []runtime.Object {
	d := testDeployment()
	d.Annotations = map[string]string{revisionAnnotation: "3"}
	d.Spec.Template.Spec.Containers[0].Image = "nginx:3"
	d.Spec.Template.Labels = map[string]string{"app": "api", podTemplateHashLabel: "h3"}
	ctrl := true
	rs := func(n int, owner string, image string) *appsv1.ReplicaSet {
		return &appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{
				Name: "api-h" + string(rune('0'+n)), Namespace: "default", Labels: map[string]string{"app": "api"},
				Annotations:     map[string]string{revisionAnnotation: string(rune('0' + n)), changeCauseAnnotation: "deploy " + image},
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "api", UID: types.UID(owner), Controller: &ctrl}},
			},
			Spec: appsv1.ReplicaSetSpec{Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "api", podTemplateHashLabel: "h" + string(rune('0'+n))}},
				Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "main", Image: image}}},
			}},
		}
	}
	return []runtime.Object{d, rs(1, "dep-uid", "nginx:1"), rs(2, "dep-uid", "nginx:2"), rs(3, "dep-uid", "nginx:3"), rs(9, "other-uid", "evil")}
}

func TestRolloutHistoryAndRollbackDeployment(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: rolloutObjects()})
	c := resClient(h)
	ctx := context.Background()

	res, err := c.RolloutHistory(ctx, connect.NewRequest(&ketuiv1.RolloutHistoryRequest{Ref: deployRef("dev")}))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, r := range res.Msg.GetRevisions() {
		s := r.GetName() + "=" + r.GetImages()[0]
		if r.GetCurrent() {
			s += "*"
		}
		got = append(got, s)
	}
	if want := "[api-h3=nginx:3* api-h2=nginx:2 api-h1=nginx:1]"; jsonish(got) != want {
		t.Fatalf("history = %v, want %s", got, want)
	}

	// Revision 0: the one before the current, like `kubectl rollout undo`.
	rb, err := c.Rollback(ctx, connect.NewRequest(&ketuiv1.RollbackRequest{Ref: deployRef("dev")}))
	if err != nil {
		t.Fatal(err)
	}
	if rb.Msg.GetRevision() != 2 || rb.Msg.GetSkipped() {
		t.Fatalf("rollback = %v", rb.Msg)
	}
	d, err := h.typed.AppsV1().Deployments("default").Get(ctx, "api", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if img := d.Spec.Template.Spec.Containers[0].Image; img != "nginx:2" {
		t.Fatalf("template image = %s", img)
	}
	if _, ok := d.Spec.Template.Labels[podTemplateHashLabel]; ok {
		t.Fatal("the ReplicaSet's pod-template-hash label must not be copied")
	}

	// Back to the template it now runs: skipped.
	rb, err = c.Rollback(ctx, connect.NewRequest(&ketuiv1.RollbackRequest{Ref: deployRef("dev"), Revision: 2}))
	if err != nil || !rb.Msg.GetSkipped() {
		t.Fatalf("same template: %v %v", rb, err)
	}
	if _, err := c.Rollback(ctx, connect.NewRequest(&ketuiv1.RollbackRequest{Ref: deployRef("dev"), Revision: 7})); codeOf(t, err) != connect.CodeNotFound {
		t.Fatalf("unknown revision: %v", err)
	}
}

func TestRollbackProtected(t *testing.T) {
	h := newHarness(t, harnessOpts{configYAML: protectionConfig, objs: rolloutObjects()})
	c := resClient(h)
	if _, err := c.Rollback(context.Background(), connect.NewRequest(&ketuiv1.RollbackRequest{Ref: deployRef("ro"), ConfirmName: "api"})); codeOf(t, err) != connect.CodePermissionDenied {
		t.Fatalf("read-only Context: %v", err)
	}
}

func TestRollbackStatefulSet(t *testing.T) {
	ctrl := true
	st := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default", UID: "sts-uid"},
		Spec:       appsv1.StatefulSetSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "pg", Image: "pg:16"}}}}},
		Status:     appsv1.StatefulSetStatus{UpdateRevision: "db-2"},
	}
	cr := func(n int64, image string) *appsv1.ControllerRevision {
		data, _ := json.Marshal(map[string]any{"spec": map[string]any{"template": map[string]any{
			"spec": map[string]any{"containers": []map[string]any{{"name": "pg", "image": image}}}, "$patch": "replace",
		}}})
		return &appsv1.ControllerRevision{
			ObjectMeta: metav1.ObjectMeta{Name: "db-" + string(rune('0'+n)), Namespace: "default",
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "StatefulSet", Name: "db", UID: "sts-uid", Controller: &ctrl}}},
			Revision: n, Data: runtime.RawExtension{Raw: data},
		}
	}
	h := newHarness(t, harnessOpts{objs: []runtime.Object{st, cr(1, "pg:15"), cr(2, "pg:16")}})
	c := resClient(h)
	ctx := context.Background()
	ref := &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Group: "apps", Kind: "StatefulSet"}, Namespace: "default", Name: "db"}

	res, err := c.RolloutHistory(ctx, connect.NewRequest(&ketuiv1.RolloutHistoryRequest{Ref: ref}))
	if err != nil {
		t.Fatal(err)
	}
	if r := res.Msg.GetRevisions(); len(r) != 2 || r[0].GetRevision() != 2 || !r[0].GetCurrent() || r[1].GetImages()[0] != "pg:15" {
		t.Fatalf("history = %v", r)
	}
	if _, err := c.Rollback(ctx, connect.NewRequest(&ketuiv1.RollbackRequest{Ref: ref})); err != nil {
		t.Fatal(err)
	}
	got, _ := h.typed.AppsV1().StatefulSets("default").Get(ctx, "db", metav1.GetOptions{})
	if img := got.Spec.Template.Spec.Containers[0].Image; img != "pg:15" {
		t.Fatalf("image after rollback = %s", img)
	}
}

func jsonish(v []string) string {
	out := "["
	for i, s := range v {
		if i > 0 {
			out += " "
		}
		out += s
	}
	return out + "]"
}
