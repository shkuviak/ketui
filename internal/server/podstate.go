package server

import (
	"fmt"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
)

// What a pod's status says, for everything that attaches to a pod: logs, exec, debug and port-forward.
// Each of them waits in its own way, on the same facts.

// podDown says why a pod can't be used ("" = it is running and not terminating).
func podDown(p *corev1.Pod) string {
	switch {
	case p.DeletionTimestamp != nil:
		return fmt.Sprintf("pod %q is terminating", p.Name)
	case p.Status.Phase == "":
		return fmt.Sprintf("pod %q is not running (phase Unknown)", p.Name)
	case p.Status.Phase != corev1.PodRunning:
		return fmt.Sprintf("pod %q is not running (phase %s)", p.Name, p.Status.Phase)
	}
	return ""
}

// podLost says why the pod that was `was` can't be used any more ("" = it still can). A pod with the same
// name may be another one.
func podLost(was, now *corev1.Pod) string {
	if now.UID != was.UID {
		return fmt.Sprintf("pod %q was replaced", was.Name)
	}
	return podDown(now)
}

// podReady: running, not terminating, condition Ready=True.
func podReady(p *corev1.Pod) bool {
	return podDown(p) == "" && slices.ContainsFunc(p.Status.Conditions, func(c corev1.PodCondition) bool {
		return c.Type == corev1.PodReady && c.Status == corev1.ConditionTrue
	})
}

// containerStatus finds the status of a container of any sort (nil = the kubelet gave none yet).
func containerStatus(p *corev1.Pod, name string) *corev1.ContainerStatus {
	for _, list := range [][]corev1.ContainerStatus{p.Status.ContainerStatuses, p.Status.EphemeralContainerStatuses, p.Status.InitContainerStatuses} {
		for i := range list {
			if list[i].Name == name {
				return &list[i]
			}
		}
	}
	return nil
}

// containerStart is when the last instance of a container started, running or not (zero = it never did, or
// this is not known). A later one means that the container restarted.
func containerStart(p *corev1.Pod, name string) (started time.Time, running bool) {
	st := containerStatus(p, name)
	switch {
	case st == nil:
	case st.State.Running != nil:
		return st.State.Running.StartedAt.Time, true
	case st.State.Terminated != nil:
		return st.State.Terminated.StartedAt.Time, false
	case st.LastTerminationState.Terminated != nil:
		return st.LastTerminationState.Terminated.StartedAt.Time, false
	}
	return time.Time{}, false
}
