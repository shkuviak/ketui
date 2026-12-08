package kube

import (
	"fmt"
	"strconv"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"

	ketuiv1 "ketui/gen/ketui/v1"
)

func fromUnstructured[T any](u *unstructured.Unstructured) (*T, error) {
	var out T
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func summarizePod(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	pod, err := fromUnstructured[corev1.Pod](u)
	if err != nil {
		return err
	}
	status, health := podStatus(pod)
	restarts := int32(0)
	readyCount, total := 0, len(pod.Spec.Containers)
	d := &ketuiv1.PodDetail{
		NodeName: pod.Spec.NodeName,
		Phase:    string(pod.Status.Phase),
		PodIp:    pod.Status.PodIP,
		Volumes:  podVolumeRefs(pod.Namespace, &pod.Spec),
	}
	images := map[string]string{}
	for _, c := range pod.Spec.InitContainers {
		images["init/"+c.Name] = c.Image
	}
	for _, c := range pod.Spec.Containers {
		images[c.Name] = c.Image
	}
	for _, cs := range pod.Status.InitContainerStatuses {
		restarts += cs.RestartCount
		d.Containers = append(d.Containers, containerStatus(cs, true, images["init/"+cs.Name]))
	}
	for _, cs := range pod.Status.ContainerStatuses {
		restarts += cs.RestartCount
		if cs.Ready {
			readyCount++
		}
		d.Containers = append(d.Containers, containerStatus(cs, false, images[cs.Name]))
	}
	if len(pod.Status.ContainerStatuses) == 0 {
		for _, c := range pod.Spec.Containers {
			d.Containers = append(d.Containers, &ketuiv1.ContainerStatus{Name: c.Name, Image: c.Image, State: "waiting"})
		}
	}
	d.Restarts = restarts
	d.Requests, d.Limits = podResources(&pod.Spec)
	if restarts > podRestartWarning {
		health = worst(health, hWarning)
	}
	s.Health, s.Status = health, status
	s.Fields["ready"] = fmt.Sprintf("%d/%d", readyCount, total)
	s.Fields["status"] = status
	s.Fields["restarts"] = strconv.Itoa(int(restarts))
	s.Fields["node"] = pod.Spec.NodeName
	s.Fields["ip"] = pod.Status.PodIP
	s.Detail = &ketuiv1.Summary_Pod{Pod: d}
	return nil
}

// podStatus follows kubectl's STATUS column, then maps it to a Health.
func podStatus(pod *corev1.Pod) (string, ketuiv1.Health) {
	reason := string(pod.Status.Phase)
	if pod.Status.Reason != "" {
		reason = pod.Status.Reason
	}
	switch pod.Status.Phase {
	case corev1.PodSucceeded:
		if pod.Status.Reason == "" {
			reason = "Completed"
		}
		return reason, hOK
	case corev1.PodFailed:
		return reason, hError
	}

	initializing := false
	for i, cs := range pod.Status.InitContainerStatuses {
		switch {
		case cs.State.Terminated != nil && cs.State.Terminated.ExitCode == 0:
			continue
		case cs.State.Running != nil && isSidecar(pod, cs.Name) && cs.Started != nil && *cs.Started:
			continue
		case cs.State.Terminated != nil:
			if cs.State.Terminated.Reason != "" {
				reason = "Init:" + cs.State.Terminated.Reason
			} else if cs.State.Terminated.Signal != 0 {
				reason = fmt.Sprintf("Init:Signal:%d", cs.State.Terminated.Signal)
			} else {
				reason = fmt.Sprintf("Init:ExitCode:%d", cs.State.Terminated.ExitCode)
			}
		case cs.State.Waiting != nil && cs.State.Waiting.Reason != "" && cs.State.Waiting.Reason != "PodInitializing":
			reason = "Init:" + cs.State.Waiting.Reason
		default:
			reason = fmt.Sprintf("Init:%d/%d", i, len(pod.Spec.InitContainers))
		}
		initializing = true
		break
	}

	allReady := len(pod.Status.ContainerStatuses) > 0
	if !initializing {
		hasRunning := false
		for i := len(pod.Status.ContainerStatuses) - 1; i >= 0; i-- {
			cs := pod.Status.ContainerStatuses[i]
			if !cs.Ready {
				allReady = false
			}
			switch {
			case cs.State.Waiting != nil && cs.State.Waiting.Reason != "":
				reason = cs.State.Waiting.Reason
			case cs.State.Terminated != nil && cs.State.Terminated.Reason != "":
				reason = cs.State.Terminated.Reason
			case cs.State.Terminated != nil && cs.State.Terminated.Signal != 0:
				reason = fmt.Sprintf("Signal:%d", cs.State.Terminated.Signal)
			case cs.State.Terminated != nil:
				reason = fmt.Sprintf("ExitCode:%d", cs.State.Terminated.ExitCode)
			case cs.Ready && cs.State.Running != nil:
				hasRunning = true
			}
		}
		if reason == "Completed" && hasRunning {
			reason = "Running"
		}
	} else {
		allReady = false
	}

	if pod.DeletionTimestamp != nil {
		if pod.Status.Reason == "NodeLost" {
			return "Unknown", hError
		}
		return "Terminating", hProgressing
	}
	switch {
	case isErrorReason(reason):
		return reason, hError
	case pod.Status.Phase == corev1.PodRunning && allReady && !initializing:
		return reason, hOK
	case pod.Status.Phase == corev1.PodUnknown:
		return reason, hWarning
	default: // Pending, ContainerCreating, PodInitializing, Init:x/y, Running but not ready
		return reason, hProgressing
	}
}

func isSidecar(pod *corev1.Pod, name string) bool {
	for _, c := range pod.Spec.InitContainers {
		if c.Name == name {
			return c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways
		}
	}
	return false
}

func containerStatus(cs corev1.ContainerStatus, init bool, specImage string) *ketuiv1.ContainerStatus {
	state := ""
	switch {
	case cs.State.Running != nil:
		state = "running"
	case cs.State.Waiting != nil:
		state = "waiting:" + cs.State.Waiting.Reason
	case cs.State.Terminated != nil:
		state = "terminated:" + cs.State.Terminated.Reason
	}
	image := specImage
	if image == "" {
		image = cs.Image
	}
	return &ketuiv1.ContainerStatus{
		Name: cs.Name, Image: image, Ready: cs.Ready, Restarts: cs.RestartCount, State: state, Init: init,
	}
}

// podVolumeRefs lists the ConfigMaps, Secrets and PVCs mounted as volumes (projected included).
// They always live in the pod's namespace.
func podVolumeRefs(namespace string, spec *corev1.PodSpec) []*ketuiv1.VolumeRef {
	var out []*ketuiv1.VolumeRef
	seen := map[string]bool{}
	add := func(kind, name string) {
		if name == "" || seen[kind+"/"+name] {
			return
		}
		seen[kind+"/"+name] = true
		out = append(out, &ketuiv1.VolumeRef{Kind: kind, Name: name, Namespace: namespace})
	}
	for _, v := range spec.Volumes {
		switch {
		case v.ConfigMap != nil:
			add("ConfigMap", v.ConfigMap.Name)
		case v.Secret != nil:
			add("Secret", v.Secret.SecretName)
		case v.PersistentVolumeClaim != nil:
			add("PersistentVolumeClaim", v.PersistentVolumeClaim.ClaimName)
		case v.Projected != nil:
			for _, src := range v.Projected.Sources {
				if src.ConfigMap != nil {
					add("ConfigMap", src.ConfigMap.Name)
				}
				if src.Secret != nil {
					add("Secret", src.Secret.Name)
				}
			}
		}
	}
	return out
}

func podResources(spec *corev1.PodSpec) (req, lim *ketuiv1.ResourceAmounts) {
	req, lim = &ketuiv1.ResourceAmounts{}, &ketuiv1.ResourceAmounts{}
	for _, c := range spec.Containers {
		if q, ok := c.Resources.Requests[corev1.ResourceCPU]; ok {
			req.CpuMillis += q.MilliValue()
		}
		if q, ok := c.Resources.Requests[corev1.ResourceMemory]; ok {
			req.MemoryBytes += q.Value()
		}
		if q, ok := c.Resources.Limits[corev1.ResourceCPU]; ok {
			lim.CpuMillis += q.MilliValue()
		}
		if q, ok := c.Resources.Limits[corev1.ResourceMemory]; ok {
			lim.MemoryBytes += q.Value()
		}
	}
	return req, lim
}
