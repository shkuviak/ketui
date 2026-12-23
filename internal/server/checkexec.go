package server

import (
	"context"
	"fmt"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	ketuiv1 "ketui/gen/ketui/v1"
)

// CheckExec is the exec pre-flight (technical-specs §4.3). It is read-only: CheckExecRequest has
// no confirm_name, so the protection interceptor leaves it alone; protection is reported in the
// response instead of being enforced.
func (s *Server) CheckExec(ctx context.Context, req *connect.Request[ketuiv1.CheckExecRequest]) (*connect.Response[ketuiv1.CheckExecResponse], error) {
	ref := req.Msg.GetRef()
	if ref == nil || ref.GetContext() == "" || ref.GetNamespace() == "" || ref.GetName() == "" {
		return nil, invalidArg("ref with context, namespace and name is required")
	}
	if k := ref.GetKind(); k != nil && k.GetKind() != "" && (k.GetKind() != "Pod" || k.GetGroup() != "") {
		return nil, invalidArg("exec needs a Pod, not " + k.GetKind())
	}
	res := &ketuiv1.CheckExecResponse{}
	deny := func(reason string) (*connect.Response[ketuiv1.CheckExecResponse], error) {
		res.Allowed, res.Reason = false, reason
		return connect.NewResponse(res), nil
	}
	denied, confirm := s.protectionOf(ref.GetContext())
	if denied != "" {
		return deny(denied)
	}
	res.NeedsConfirmation = confirm
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	pod, err := cl.Typed.CoreV1().Pods(ref.GetNamespace()).Get(ctx, ref.GetName(), metav1.GetOptions{})
	switch {
	case apierrors.IsNotFound(err):
		return deny(fmt.Sprintf("pod %q not found", ref.GetName()))
	case apierrors.IsForbidden(err):
		return deny(connectMessage(toConnect(err)))
	case err != nil:
		return nil, toConnect(err)
	}
	for _, c := range pod.Spec.Containers {
		res.Containers = append(res.Containers, c.Name)
	}
	if pod.DeletionTimestamp != nil {
		return deny(fmt.Sprintf("pod %q is terminating", pod.Name))
	}
	if pod.Status.Phase != corev1.PodRunning {
		phase := string(pod.Status.Phase)
		if phase == "" {
			phase = "Unknown"
		}
		return deny(fmt.Sprintf("pod %q is not running (phase %s)", pod.Name, phase))
	}
	container := req.Msg.GetContainer()
	if container == "" {
		container = defaultContainer(pod)
	}
	if !hasContainer(pod, container) {
		return deny(fmt.Sprintf("container %q is not valid for pod %q", container, pod.Name))
	}
	for _, cst := range pod.Status.ContainerStatuses {
		if cst.Name == container && cst.State.Running == nil {
			return deny(fmt.Sprintf("container %q is not running", container))
		}
	}

	if denied, err = podDenied(ctx, cl, ref.GetNamespace(), ref.GetName(), "exec", "exec into"); err != nil {
		return nil, err
	}
	if denied != "" {
		return deny(denied)
	}
	res.Allowed = true
	return connect.NewResponse(res), nil
}

func hasContainer(pod *corev1.Pod, name string) bool {
	for _, c := range pod.Spec.Containers {
		if c.Name == name {
			return true
		}
	}
	for _, c := range pod.Spec.EphemeralContainers {
		if c.Name == name {
			return true
		}
	}
	return false
}
