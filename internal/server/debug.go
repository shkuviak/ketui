package server

import (
	"context"
	"fmt"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	utilrand "k8s.io/apimachinery/pkg/util/rand"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

// Debug containers (technical-specs §7.5): an ephemeral container in a Pod, or a throwaway pod
// on a Node, like `kubectl debug`. Protection is checked by the interceptor (DebugRequest carries
// ref and confirm_name); the Frontend then attaches through /ws/exec?attach=1.

const (
	// DefaultDebugImage is used when the request names no image.
	DefaultDebugImage = "busybox:1.37"
	// DebugLabel marks the pods the Backend created for a Node debug session. Only pods with
	// DebugLabel=DebugThrowaway are ever deleted when an attach session ends.
	DebugLabel     = "ketui.dev/debug"
	DebugThrowaway = "throwaway"
	// debugContainer is the container name of a Node debug pod.
	debugContainer = "debugger"
	maxPodName     = 63
)

// Package variables so tests can shorten them.
var (
	debugStartTimeout = 2 * time.Minute
	debugPollInterval = 500 * time.Millisecond
)

// Debug starts a debug container and returns once it runs.
func (s *Server) Debug(ctx context.Context, req *connect.Request[ketuiv1.DebugRequest]) (*connect.Response[ketuiv1.DebugResponse], error) {
	ref := req.Msg.GetRef()
	if ref == nil || ref.GetContext() == "" || ref.GetName() == "" {
		return nil, invalidArg("ref with context and name is required")
	}
	k := ref.GetKind()
	isPod := k.GetGroup() == "" && k.GetKind() == "Pod"
	isNode := k.GetGroup() == "" && k.GetKind() == "Node"
	if !isPod && !isNode {
		return nil, invalidArg("only Pods and Nodes can be debugged")
	}
	if isPod && ref.GetNamespace() == "" {
		return nil, invalidArg("ref.namespace is required for a Pod")
	}
	image := req.Msg.GetImage()
	if image == "" {
		image = DefaultDebugImage
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	var res *ketuiv1.DebugResponse
	if isPod {
		res, err = debugPod(ctx, cl, ref.GetNamespace(), ref.GetName(), image, req.Msg.GetTargetContainer())
	} else {
		ns := req.Msg.GetNamespace()
		if ns == "" {
			ns = "default"
		}
		res, err = debugNode(ctx, cl, ns, ref.GetName(), image, req.Msg.GetPrivileged())
	}
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(res), nil
}

// debugPod adds an ephemeral container to a running Pod.
func debugPod(ctx context.Context, cl *kube.Clients, ns, name, image, target string) (*ketuiv1.DebugResponse, error) {
	pods := cl.Typed.CoreV1().Pods(ns)
	pod, err := pods.Get(ctx, name, getOpts)
	if err != nil {
		return nil, toConnect(err)
	}
	if pod.DeletionTimestamp != nil || pod.Status.Phase != corev1.PodRunning {
		phase := string(pod.Status.Phase)
		if pod.DeletionTimestamp != nil {
			phase = "Terminating"
		}
		return nil, failedPrecondition(fmt.Sprintf("pod %q is not running (%s)", name, phase))
	}
	if target != "" && !hasRegularContainer(pod, target) {
		return nil, invalidArg(fmt.Sprintf("container %q is not in pod %q", target, name))
	}
	container := uniqueDebugName(pod)
	ec := corev1.EphemeralContainer{
		EphemeralContainerCommon: corev1.EphemeralContainerCommon{
			Name:                     container,
			Image:                    image,
			ImagePullPolicy:          corev1.PullIfNotPresent,
			Stdin:                    true,
			TTY:                      true,
			TerminationMessagePolicy: corev1.TerminationMessageReadFile,
		},
		TargetContainerName: target,
	}
	pod = pod.DeepCopy()
	pod.Spec.EphemeralContainers = append(pod.Spec.EphemeralContainers, ec)
	if _, err := pods.UpdateEphemeralContainers(ctx, name, pod, metav1.UpdateOptions{}); err != nil {
		if apierrors.IsNotFound(err) && podExists(ctx, cl, ns, name) {
			// The pod exists, so the ephemeralcontainers subresource does not (Kubernetes < 1.25).
			return nil, failedPrecondition("this cluster does not support ephemeral containers")
		}
		return nil, toConnect(err)
	}
	if err := waitRunning(ctx, cl, ns, name, container, true); err != nil {
		return nil, err
	}
	return &ketuiv1.DebugResponse{Namespace: ns, Pod: name, Container: container}, nil
}

func podExists(ctx context.Context, cl *kube.Clients, ns, name string) bool {
	_, err := cl.Typed.CoreV1().Pods(ns).Get(ctx, name, getOpts)
	return err == nil
}

// debugNode creates a throwaway pod on a Node with the host's namespaces and root filesystem.
func debugNode(ctx context.Context, cl *kube.Clients, ns, node, image string, privileged bool) (*ketuiv1.DebugResponse, error) {
	if _, err := cl.Typed.CoreV1().Nodes().Get(ctx, node, getOpts); err != nil {
		return nil, toConnect(err)
	}
	pod, err := cl.Typed.CoreV1().Pods(ns).Create(ctx, nodeDebugPod(ns, node, image, privileged, utilrand.String(5)), metav1.CreateOptions{})
	if err != nil {
		return nil, toConnect(err)
	}
	if err := waitRunning(ctx, cl, ns, pod.Name, debugContainer, false); err != nil {
		deletePod(cl, ns, pod.Name)
		return nil, err
	}
	return &ketuiv1.DebugResponse{Namespace: ns, Pod: pod.Name, Container: debugContainer, Throwaway: true}, nil
}

// nodeDebugName is "node-debugger-<node>-<rand>", the Node name cut to fit.
func nodeDebugName(node, rand string) string {
	prefix, suffix := "node-debugger-", "-"+rand
	if len(prefix)+len(node)+len(suffix) > maxPodName {
		node = node[:maxPodName-len(prefix)-len(suffix)]
	}
	return prefix + node + suffix
}

// nodeDebugPod is what `kubectl debug node/<node> -it --image=…` creates (profile "legacy", or
// "sysadmin" when privileged), labelled so the Backend can delete it after the session.
func nodeDebugPod(ns, node, image string, privileged bool, rand string) *corev1.Pod {
	var sc *corev1.SecurityContext
	if privileged {
		sc = &corev1.SecurityContext{Privileged: &privileged}
	}
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      nodeDebugName(node, rand),
			Namespace: ns,
			Labels:    map[string]string{DebugLabel: DebugThrowaway, "app.kubernetes.io/managed-by": "ketui"},
		},
		Spec: corev1.PodSpec{
			NodeName:      node,
			HostPID:       true,
			HostNetwork:   true,
			HostIPC:       true,
			RestartPolicy: corev1.RestartPolicyNever,
			Tolerations:   []corev1.Toleration{{Operator: corev1.TolerationOpExists}},
			Containers: []corev1.Container{{
				Name:                     debugContainer,
				Image:                    image,
				ImagePullPolicy:          corev1.PullIfNotPresent,
				Stdin:                    true,
				StdinOnce:                true,
				TTY:                      true,
				TerminationMessagePolicy: corev1.TerminationMessageReadFile,
				SecurityContext:          sc,
				VolumeMounts:             []corev1.VolumeMount{{Name: "host-root", MountPath: "/host"}},
			}},
			Volumes: []corev1.Volume{{Name: "host-root", VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/"}}}},
		},
	}
}

// uniqueDebugName is "debugger-<5 chars>", not used yet by any container of the pod.
func uniqueDebugName(pod *corev1.Pod) string {
	for {
		n := "debugger-" + utilrand.String(5)
		if !hasContainer(pod, n) {
			return n
		}
	}
}

func hasRegularContainer(pod *corev1.Pod, name string) bool {
	for _, c := range pod.Spec.Containers {
		if c.Name == name {
			return true
		}
	}
	return false
}

// debugStartFailures are waiting reasons that will not fix themselves.
var debugStartFailures = map[string]bool{
	"ErrImagePull":               true,
	"ImagePullBackOff":           true,
	"InvalidImageName":           true,
	"ErrImageNeverPull":          true,
	"CreateContainerError":       true,
	"CreateContainerConfigError": true,
	"RunContainerError":          true,
}

// waitRunning polls the pod until the container runs, fails, or debugStartTimeout passes.
func waitRunning(ctx context.Context, cl *kube.Clients, ns, pod, container string, ephemeral bool) error {
	ctx, cancel := context.WithTimeout(ctx, debugStartTimeout)
	defer cancel()
	tick := time.NewTicker(debugPollInterval)
	defer tick.Stop()
	last := "waiting to be scheduled"
	for {
		p, err := cl.Typed.CoreV1().Pods(ns).Get(ctx, pod, getOpts)
		if err != nil && ctx.Err() == nil {
			return toConnect(err)
		}
		if err == nil {
			done, msg, err := debugState(p, container, ephemeral)
			if done || err != nil {
				return err
			}
			if msg != "" {
				last = msg
			}
		}
		select {
		case <-tick.C:
		case <-ctx.Done():
			if ctx.Err() == context.DeadlineExceeded {
				return connect.NewError(connect.CodeDeadlineExceeded, fmt.Errorf("debug container %q did not start in %s: %s", container, debugStartTimeout, last))
			}
			return connect.NewError(connect.CodeCanceled, ctx.Err())
		}
	}
}

// debugState reports whether the container runs (done), why it waits (msg), or why it failed.
func debugState(p *corev1.Pod, container string, ephemeral bool) (done bool, msg string, err error) {
	statuses := p.Status.ContainerStatuses
	if ephemeral {
		statuses = p.Status.EphemeralContainerStatuses
	}
	if p.Status.Phase == corev1.PodFailed || p.Status.Phase == corev1.PodSucceeded {
		return false, "", failedPrecondition(fmt.Sprintf("pod %q ended (%s) before the debug container started", p.Name, p.Status.Phase))
	}
	for _, c := range p.Status.Conditions {
		if c.Type == corev1.PodScheduled && c.Status == corev1.ConditionFalse && c.Message != "" {
			msg = "not scheduled: " + c.Message
		}
	}
	for _, st := range statuses {
		if st.Name != container {
			continue
		}
		switch {
		case st.State.Running != nil:
			return true, "", nil
		case st.State.Terminated != nil:
			t := st.State.Terminated
			why := t.Reason
			if t.Message != "" {
				why += ": " + t.Message
			}
			return false, "", failedPrecondition(fmt.Sprintf("debug container %q exited (code %d) %s", container, t.ExitCode, why))
		case st.State.Waiting != nil:
			w := st.State.Waiting
			if debugStartFailures[w.Reason] {
				why := w.Reason
				if w.Message != "" {
					why += ": " + w.Message
				}
				return false, "", failedPrecondition(fmt.Sprintf("debug container %q cannot start: %s", container, why))
			}
			if w.Reason != "" {
				msg = w.Reason
			}
		}
	}
	return false, msg, nil
}

// deleteThrowaway deletes a pod created by debugNode, and nothing else: after an attach session
// ends, or when it failed to start.
func (s *Server) deleteThrowaway(cl *kube.Clients, ns, pod string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	p, err := cl.Typed.CoreV1().Pods(ns).Get(ctx, pod, getOpts)
	if err != nil || p.Labels[DebugLabel] != DebugThrowaway {
		return
	}
	deletePod(cl, ns, pod)
}

func deletePod(cl *kube.Clients, ns, pod string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	zero := int64(0)
	_ = cl.Typed.CoreV1().Pods(ns).Delete(ctx, pod, metav1.DeleteOptions{GracePeriodSeconds: &zero})
}
