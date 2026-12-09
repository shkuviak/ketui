package server

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

func testCronJob(ns, name string, suspend bool) *batchv1.CronJob {
	return &batchv1.CronJob{
		TypeMeta:   metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJob"},
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name, UID: "cj-uid"},
		Spec: batchv1.CronJobSpec{
			Schedule: "*/5 * * * *",
			Suspend:  &suspend,
			JobTemplate: batchv1.JobTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": name}, Annotations: map[string]string{"team": "payments"}},
				Spec: batchv1.JobSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{
					RestartPolicy: corev1.RestartPolicyNever,
					Containers:    []corev1.Container{{Name: "main", Image: "busybox"}},
				}}},
			},
		},
	}
}

func cronJobRefOf(ctx, ns, name string) *ketuiv1.ResourceRef {
	return &ketuiv1.ResourceRef{Context: ctx, Kind: &ketuiv1.KindRef{Group: "batch", Version: "v1", Kind: "CronJob"}, Namespace: ns, Name: name}
}

func TestTriggerCronJob(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testCronJob("default", "report", true)}, configYAML: "contexts:\n  ro: {readOnly: true}\n"})
	c := ketuiv1connect.NewCronJobServiceClient(h.bearer(), h.http.URL)
	ctx := context.Background()

	// A suspended CronJob can still be run by hand.
	res, err := c.Trigger(ctx, connect.NewRequest(&ketuiv1.TriggerCronJobRequest{Ref: cronJobRefOf("dev", "default", "report")}))
	if err != nil {
		t.Fatal(err)
	}
	ref := res.Msg.GetJob()
	if ref.GetKind().GetKind() != "Job" || ref.GetNamespace() != "default" || !strings.HasPrefix(ref.GetName(), "report-manual-") || len(ref.GetName()) != len("report-manual-")+5 {
		t.Fatalf("job ref %v", ref)
	}
	job, err := h.typed.BatchV1().Jobs("default").Get(ctx, ref.GetName(), metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if job.Annotations[InstantiateAnnotation] != "manual" || job.Annotations["team"] != "payments" || job.Labels["app"] != "report" {
		t.Fatalf("metadata %v %v", job.Labels, job.Annotations)
	}
	if o := job.OwnerReferences; len(o) != 1 || o[0].Kind != "CronJob" || o[0].Name != "report" || o[0].Controller == nil || !*o[0].Controller {
		t.Fatalf("owner %v", o)
	}
	if job.Spec.Template.Spec.Containers[0].Image != "busybox" {
		t.Fatalf("spec %v", job.Spec)
	}

	// Protection, unknown CronJob, other kinds.
	if _, err := c.Trigger(ctx, connect.NewRequest(&ketuiv1.TriggerCronJobRequest{Ref: cronJobRefOf("ro", "default", "report")})); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("read-only: %v", err)
	}
	if _, err := c.Trigger(ctx, connect.NewRequest(&ketuiv1.TriggerCronJobRequest{Ref: cronJobRefOf("prod-eu", "default", "report")})); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("protected without the name: %v", err)
	}
	if _, err := c.Trigger(ctx, connect.NewRequest(&ketuiv1.TriggerCronJobRequest{Ref: cronJobRefOf("dev", "default", "nope")})); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("unknown: %v", err)
	}
	bad := cronJobRefOf("dev", "default", "report")
	bad.Kind = &ketuiv1.KindRef{Group: "apps", Kind: "Deployment"}
	if _, err := c.Trigger(ctx, connect.NewRequest(&ketuiv1.TriggerCronJobRequest{Ref: bad})); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("other kind: %v", err)
	}
}

func TestManualJobName(t *testing.T) {
	if got := manualJobName("report", "abcde"); got != "report-manual-abcde" {
		t.Fatal(got)
	}
	long := strings.Repeat("x", 70)
	if got := manualJobName(long, "abcde"); len(got) != maxJobName || !strings.HasSuffix(got, "-manual-abcde") {
		t.Fatalf("%q (%d)", got, len(got))
	}
}

func TestSuspendCronJob(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testCronJob("default", "report", false)}})
	c := ketuiv1connect.NewCronJobServiceClient(h.bearer(), h.http.URL)
	ctx := context.Background()
	suspended := func() bool {
		cj, err := h.typed.BatchV1().CronJobs("default").Get(ctx, "report", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return cj.Spec.Suspend != nil && *cj.Spec.Suspend
	}
	res, err := c.Suspend(ctx, connect.NewRequest(&ketuiv1.SuspendCronJobRequest{Ref: cronJobRefOf("dev", "default", "report"), Suspend: true}))
	if err != nil || !res.Msg.Changed || !suspended() {
		t.Fatalf("suspend: %v %v", res, err)
	}
	res, err = c.Suspend(ctx, connect.NewRequest(&ketuiv1.SuspendCronJobRequest{Ref: cronJobRefOf("dev", "default", "report"), Suspend: true}))
	if err != nil || res.Msg.Changed {
		t.Fatalf("suspend again must be a no-op: %v %v", res, err)
	}
	if _, err := c.Suspend(ctx, connect.NewRequest(&ketuiv1.SuspendCronJobRequest{Ref: cronJobRefOf("dev", "default", "report")})); err != nil || suspended() {
		t.Fatalf("resume: %v", err)
	}
	if _, err := c.Suspend(ctx, connect.NewRequest(&ketuiv1.SuspendCronJobRequest{Ref: cronJobRefOf("prod-eu", "default", "report"), Suspend: true, ConfirmName: "report"})); err != nil {
		t.Fatalf("protected with the name: %v", err)
	}
}
