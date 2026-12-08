package kube

import (
	"fmt"
	"strconv"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	ketuiv1 "ketui/gen/ketui/v1"
)

func replicasOr1(r *int32) int32 {
	if r == nil {
		return 1
	}
	return *r
}

func matchLabels(sel *metav1.LabelSelector) map[string]string {
	if sel == nil {
		return nil
	}
	return copyMap(sel.MatchLabels)
}

func i32(v int32) string { return strconv.Itoa(int(v)) }

func setWorkload(s *ketuiv1.Summary, d *ketuiv1.WorkloadDetail, inProgress bool) {
	s.Health = workloadHealth(d.Desired, d.Ready, inProgress)
	s.Status = fmt.Sprintf("%d/%d ready", d.Ready, d.Desired)
	s.Detail = &ketuiv1.Summary_Workload{Workload: d}
}

func summarizeDeployment(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[appsv1.Deployment](u)
	if err != nil {
		return err
	}
	st := o.Status
	d := &ketuiv1.WorkloadDetail{
		Desired: replicasOr1(o.Spec.Replicas), Ready: st.ReadyReplicas, Updated: st.UpdatedReplicas,
		Available: st.AvailableReplicas, Selector: matchLabels(o.Spec.Selector), Scalable: true, Restartable: true,
	}
	inProgress := st.ObservedGeneration < o.Generation ||
		st.UpdatedReplicas < d.Desired || st.Replicas > st.UpdatedReplicas
	for _, c := range st.Conditions {
		if c.Type == appsv1.DeploymentProgressing && c.Reason == "ProgressDeadlineExceeded" {
			inProgress = false
		}
	}
	if o.Spec.Paused {
		inProgress = false
	}
	setWorkload(s, d, inProgress)
	s.Fields["ready"] = fmt.Sprintf("%d/%d", d.Ready, d.Desired)
	s.Fields["updated"] = i32(d.Updated)
	s.Fields["available"] = i32(d.Available)
	return nil
}

func summarizeReplicaSet(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[appsv1.ReplicaSet](u)
	if err != nil {
		return err
	}
	st := o.Status
	d := &ketuiv1.WorkloadDetail{
		Desired: replicasOr1(o.Spec.Replicas), Ready: st.ReadyReplicas, Updated: st.FullyLabeledReplicas,
		Available: st.AvailableReplicas, Selector: matchLabels(o.Spec.Selector), Scalable: true,
	}
	inProgress := st.ObservedGeneration < o.Generation || st.Replicas != d.Desired
	setWorkload(s, d, inProgress)
	s.Fields["desired"] = i32(d.Desired)
	s.Fields["current"] = i32(st.Replicas)
	s.Fields["ready"] = i32(d.Ready)
	return nil
}

func summarizeStatefulSet(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[appsv1.StatefulSet](u)
	if err != nil {
		return err
	}
	st := o.Status
	d := &ketuiv1.WorkloadDetail{
		Desired: replicasOr1(o.Spec.Replicas), Ready: st.ReadyReplicas, Updated: st.UpdatedReplicas,
		Available: st.AvailableReplicas, Selector: matchLabels(o.Spec.Selector), Scalable: true, Restartable: true,
	}
	inProgress := st.ObservedGeneration < o.Generation
	if o.Spec.UpdateStrategy.Type != appsv1.OnDeleteStatefulSetStrategyType {
		inProgress = inProgress || (st.UpdateRevision != "" && st.CurrentRevision != st.UpdateRevision) ||
			st.UpdatedReplicas < d.Desired
	}
	setWorkload(s, d, inProgress)
	s.Fields["ready"] = fmt.Sprintf("%d/%d", d.Ready, d.Desired)
	return nil
}

func summarizeDaemonSet(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[appsv1.DaemonSet](u)
	if err != nil {
		return err
	}
	st := o.Status
	d := &ketuiv1.WorkloadDetail{
		Desired: st.DesiredNumberScheduled, Ready: st.NumberReady, Updated: st.UpdatedNumberScheduled,
		Available: st.NumberAvailable, Selector: matchLabels(o.Spec.Selector), Restartable: true,
	}
	inProgress := st.ObservedGeneration < o.Generation ||
		(o.Spec.UpdateStrategy.Type != appsv1.OnDeleteDaemonSetStrategyType && st.UpdatedNumberScheduled < d.Desired)
	setWorkload(s, d, inProgress)
	s.Fields["desired"] = i32(d.Desired)
	s.Fields["current"] = i32(st.CurrentNumberScheduled)
	s.Fields["ready"] = i32(d.Ready)
	s.Fields["updated"] = i32(d.Updated)
	s.Fields["available"] = i32(d.Available)
	return nil
}

func jobCondition(o *batchv1.Job, t batchv1.JobConditionType) bool {
	for _, c := range o.Status.Conditions {
		if c.Type == t && c.Status == corev1.ConditionTrue {
			return true
		}
	}
	return false
}

func summarizeJob(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[batchv1.Job](u)
	if err != nil {
		return err
	}
	completions := replicasOr1(o.Spec.Completions)
	switch {
	case jobCondition(o, batchv1.JobComplete):
		s.Health, s.Status = hOK, "Complete"
	case jobCondition(o, batchv1.JobFailed):
		s.Health, s.Status = hError, "Failed"
	case o.Spec.Suspend != nil && *o.Spec.Suspend:
		s.Health, s.Status = hProgressing, "Suspended"
	default:
		s.Health, s.Status = hProgressing, "Running"
	}
	s.Fields["status"] = s.Status
	s.Fields["completions"] = fmt.Sprintf("%d/%d", o.Status.Succeeded, completions)
	if o.Status.StartTime != nil && o.Status.CompletionTime != nil {
		s.Fields["duration"] = o.Status.CompletionTime.Sub(o.Status.StartTime.Time).Round(time.Second).String()
	} else {
		s.Fields["duration"] = ""
	}
	ready := int32(0)
	if o.Status.Ready != nil {
		ready = *o.Status.Ready
	}
	s.Detail = &ketuiv1.Summary_Workload{Workload: &ketuiv1.WorkloadDetail{
		Desired: completions, Ready: ready, Updated: o.Status.Succeeded, Available: o.Status.Active,
		Selector: matchLabels(o.Spec.Selector),
	}}
	return nil
}

func summarizeCronJob(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[batchv1.CronJob](u)
	if err != nil {
		return err
	}
	suspended := o.Spec.Suspend != nil && *o.Spec.Suspend
	s.Health = hOK
	switch {
	case suspended:
		s.Status = "Suspended"
	case len(o.Status.Active) > 0:
		s.Status = "Active"
	default:
		s.Status = "Scheduled"
	}
	s.Fields["schedule"] = o.Spec.Schedule
	s.Fields["suspend"] = strconv.FormatBool(suspended)
	s.Fields["active"] = strconv.Itoa(len(o.Status.Active))
	s.Fields["last_schedule"] = ""
	if o.Status.LastScheduleTime != nil {
		s.Fields["last_schedule"] = rfc3339(o.Status.LastScheduleTime.Time)
	}
	return nil
}
