package server

import (
	"context"
	"encoding/json"
	"maps"

	"connectrpc.com/connect"
	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	utilrand "k8s.io/apimachinery/pkg/util/rand"

	ketuiv1 "ketui/gen/ketui/v1"
)

// CronJobs (technical-specs §7.4): run one now, suspend or resume it. Protection is checked by
// the interceptor (both requests carry ref and confirm_name).

// InstantiateAnnotation marks a Job created by hand from a CronJob (as `kubectl create job --from`).
const InstantiateAnnotation = "cronjob.kubernetes.io/instantiate"

// maxJobName keeps "<cronjob>-manual-xxxxx" a valid label value (the Job's name becomes the
// batch.kubernetes.io/job-name label of its pods).
const maxJobName = 63

func cronJobRef(ref *ketuiv1.ResourceRef) error {
	if ref == nil || ref.GetContext() == "" || ref.GetName() == "" || ref.GetNamespace() == "" {
		return invalidArg("ref with context, namespace and name is required")
	}
	if k := ref.GetKind(); k.GetGroup() != "batch" || k.GetKind() != "CronJob" {
		return invalidArg("only CronJobs can be triggered or suspended")
	}
	return nil
}

// manualJobName is "<cronjob>-manual-<5 random chars>", the CronJob name cut to fit.
func manualJobName(cronJob, rand string) string {
	suffix := "-manual-" + rand
	if len(cronJob)+len(suffix) > maxJobName {
		cronJob = cronJob[:maxJobName-len(suffix)]
	}
	return cronJob + suffix
}

// jobFromCronJob is what `kubectl create job --from=cronjob/<name>` creates.
func jobFromCronJob(cj *batchv1.CronJob, name string) *batchv1.Job {
	annotations := maps.Clone(cj.Spec.JobTemplate.Annotations)
	if annotations == nil {
		annotations = map[string]string{}
	}
	annotations[InstantiateAnnotation] = "manual"
	return &batchv1.Job{
		TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"},
		ObjectMeta: metav1.ObjectMeta{
			Name:            name,
			Namespace:       cj.Namespace,
			Labels:          maps.Clone(cj.Spec.JobTemplate.Labels),
			Annotations:     annotations,
			OwnerReferences: []metav1.OwnerReference{*metav1.NewControllerRef(cj, batchv1.SchemeGroupVersion.WithKind("CronJob"))},
		},
		Spec: *cj.Spec.JobTemplate.Spec.DeepCopy(),
	}
}

// Trigger creates a Job from a CronJob's template now.
func (s *Server) Trigger(ctx context.Context, req *connect.Request[ketuiv1.TriggerCronJobRequest]) (*connect.Response[ketuiv1.TriggerCronJobResponse], error) {
	ref := req.Msg.GetRef()
	if err := cronJobRef(ref); err != nil {
		return nil, err
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	cj, err := cl.Typed.BatchV1().CronJobs(ref.GetNamespace()).Get(ctx, ref.GetName(), getOpts)
	if err != nil {
		return nil, toConnect(err)
	}
	job, err := cl.Typed.BatchV1().Jobs(cj.Namespace).Create(ctx, jobFromCronJob(cj, manualJobName(cj.Name, utilrand.String(5))), metav1.CreateOptions{})
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.TriggerCronJobResponse{Job: &ketuiv1.ResourceRef{
		Context: ref.GetContext(), Kind: &ketuiv1.KindRef{Group: "batch", Version: "v1", Kind: "Job"},
		Namespace: job.Namespace, Name: job.Name, Uid: string(job.UID),
	}}), nil
}

// Suspend sets a CronJob's spec.suspend.
func (s *Server) Suspend(ctx context.Context, req *connect.Request[ketuiv1.SuspendCronJobRequest]) (*connect.Response[ketuiv1.SuspendCronJobResponse], error) {
	ref := req.Msg.GetRef()
	if err := cronJobRef(ref); err != nil {
		return nil, err
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	cjs := cl.Typed.BatchV1().CronJobs(ref.GetNamespace())
	cj, err := cjs.Get(ctx, ref.GetName(), getOpts)
	if err != nil {
		return nil, toConnect(err)
	}
	want := req.Msg.GetSuspend()
	if (cj.Spec.Suspend != nil && *cj.Spec.Suspend) == want {
		return connect.NewResponse(&ketuiv1.SuspendCronJobResponse{}), nil
	}
	patch, _ := json.Marshal(map[string]any{"spec": map[string]any{"suspend": want}})
	if _, err := cjs.Patch(ctx, cj.Name, types.MergePatchType, patch, metav1.PatchOptions{}); err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.SuspendCronJobResponse{Changed: true}), nil
}
