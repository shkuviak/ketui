package server

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/util/intstr"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

// Port-forward targets (technical-specs §7.1).
type pfKind int

const (
	pfPod pfKind = iota
	pfService
	pfWorkload
)

// pfKindOf says how a ref is forwarded: a Pod directly, a Service through a ready pod matching its
// selector, a workload through one of its ready pods.
func pfKindOf(k *ketuiv1.KindRef) (pfKind, error) {
	switch {
	case k.GetGroup() == "" && k.GetKind() == "Pod":
		return pfPod, nil
	case k.GetGroup() == "" && k.GetKind() == "Service":
		return pfService, nil
	case k.GetGroup() == "apps" && (k.GetKind() == "Deployment" || k.GetKind() == "StatefulSet" || k.GetKind() == "DaemonSet" || k.GetKind() == "ReplicaSet"):
		return pfWorkload, nil
	}
	return 0, invalidArg(fmt.Sprintf("port-forward needs a Pod, Service, Deployment, StatefulSet, DaemonSet or ReplicaSet, not %s", k.GetKind()))
}

// pfPortSpec is the remote port asked for: a number, or a port name when the number is 0.
// For a Service it names a service port; otherwise a container port.
type pfPortSpec struct {
	number int32
	name   string
}

func (p pfPortSpec) String() string {
	if p.number != 0 {
		return fmt.Sprint(p.number)
	}
	return fmt.Sprintf("%q", p.name)
}

// pfResolved is where a target leads right now.
type pfResolved struct {
	pod         *corev1.Pod
	remotePort  int32 // on the pod
	portName    string
	servicePort int32 // Service target: the service port
}

func failedPrecondition(msg string) error {
	return connect.NewError(connect.CodeFailedPrecondition, errors.New(msg))
}

func notFound(msg string) error {
	return connect.NewError(connect.CodeNotFound, errors.New(msg))
}

// podReady: Running, not terminating, condition Ready=True.
func podReady(p *corev1.Pod) bool {
	if p.DeletionTimestamp != nil || p.Status.Phase != corev1.PodRunning {
		return false
	}
	for _, c := range p.Status.Conditions {
		if c.Type == corev1.PodReady {
			return c.Status == corev1.ConditionTrue
		}
	}
	return false
}

// podUsable is the weaker check for an explicitly chosen Pod: running and not terminating.
func podUsable(p *corev1.Pod) error {
	if p.DeletionTimestamp != nil {
		return failedPrecondition(fmt.Sprintf("pod %q is terminating", p.Name))
	}
	if p.Status.Phase != corev1.PodRunning {
		phase := string(p.Status.Phase)
		if phase == "" {
			phase = "Unknown"
		}
		return failedPrecondition(fmt.Sprintf("pod %q is not running (phase %s)", p.Name, phase))
	}
	return nil
}

// containerPort finds a TCP container port by name in a pod.
func containerPort(p *corev1.Pod, name string) (int32, bool) {
	for _, c := range p.Spec.Containers {
		for _, cp := range c.Ports {
			if cp.Name == name && (cp.Protocol == "" || cp.Protocol == corev1.ProtocolTCP) {
				return cp.ContainerPort, true
			}
		}
	}
	return 0, false
}

// containerPortName names a container port number of a pod, if declared.
func containerPortName(p *corev1.Pod, port int32) string {
	for _, c := range p.Spec.Containers {
		for _, cp := range c.Ports {
			if cp.ContainerPort == port {
				return cp.Name
			}
		}
	}
	return ""
}

// podPort resolves a container port spec against a pod.
func podPort(p *corev1.Pod, spec pfPortSpec) (int32, string, error) {
	if spec.number != 0 {
		return spec.number, containerPortName(p, spec.number), nil
	}
	if n, ok := containerPort(p, spec.name); ok {
		return n, spec.name, nil
	}
	return 0, "", invalidArg(fmt.Sprintf("pod %q has no TCP port named %q", p.Name, spec.name))
}

// servicePort finds the asked service port.
func servicePort(svc *corev1.Service, spec pfPortSpec) (*corev1.ServicePort, error) {
	for i := range svc.Spec.Ports {
		sp := &svc.Spec.Ports[i]
		if (spec.number != 0 && sp.Port == spec.number) || (spec.number == 0 && sp.Name == spec.name) {
			if sp.Protocol != "" && sp.Protocol != corev1.ProtocolTCP {
				return nil, invalidArg(fmt.Sprintf("service port %s is %s: only TCP can be forwarded", spec, sp.Protocol))
			}
			return sp, nil
		}
	}
	return nil, invalidArg(fmt.Sprintf("service %q has no port %s", svc.Name, spec))
}

// targetPortOn maps a service port to the pod port: a number (0 = the service port itself), or a
// named targetPort resolved against the pod's container ports.
func targetPortOn(sp *corev1.ServicePort, p *corev1.Pod) (int32, string, bool) {
	tp := sp.TargetPort
	if tp.Type == intstr.String {
		n, ok := containerPort(p, tp.StrVal)
		return n, tp.StrVal, ok
	}
	n := tp.IntVal
	if n == 0 {
		n = sp.Port
	}
	return n, containerPortName(p, n), true
}

// readyPodsFirst orders pods: ready ones first, then by name; non-running ones are dropped.
func readyPodsFirst(pods []*corev1.Pod) []*corev1.Pod {
	var out []*corev1.Pod
	for _, p := range pods {
		if podReady(p) {
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// pfResolve resolves a target to a ready pod and the port on it (technical-specs §7.1).
func (s *Server) pfResolve(ctx context.Context, cl *kube.Clients, ref *ketuiv1.ResourceRef, kind pfKind, spec pfPortSpec) (*pfResolved, error) {
	ns, name := ref.GetNamespace(), ref.GetName()
	switch kind {
	case pfPod:
		p, err := cl.Typed.CoreV1().Pods(ns).Get(ctx, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			return nil, notFound(fmt.Sprintf("pod %q not found", name))
		}
		if err != nil {
			return nil, toConnect(err)
		}
		if err := podUsable(p); err != nil {
			return nil, err
		}
		port, pname, err := podPort(p, spec)
		if err != nil {
			return nil, err
		}
		return &pfResolved{pod: p, remotePort: port, portName: pname}, nil

	case pfService:
		svc, err := cl.Typed.CoreV1().Services(ns).Get(ctx, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			return nil, notFound(fmt.Sprintf("service %q not found", name))
		}
		if err != nil {
			return nil, toConnect(err)
		}
		sp, err := servicePort(svc, spec)
		if err != nil {
			return nil, err
		}
		pods, err := s.servicePods(ctx, cl, svc)
		if err != nil {
			return nil, err
		}
		for _, p := range readyPodsFirst(pods) {
			if n, pname, ok := targetPortOn(sp, p); ok {
				if pname == "" {
					pname = sp.Name
				}
				return &pfResolved{pod: p, remotePort: n, portName: pname, servicePort: sp.Port}, nil
			}
		}
		if sp.TargetPort.Type == intstr.String && len(readyPodsFirst(pods)) > 0 {
			return nil, failedPrecondition(fmt.Sprintf("no ready pod of service %q declares the target port %q", name, sp.TargetPort.StrVal))
		}
		return nil, failedPrecondition(fmt.Sprintf("no ready pod for service %q", name))

	default:
		pods, err := s.workloadPods(ctx, cl, ref)
		if err != nil {
			return nil, err
		}
		var lastErr error
		for _, p := range readyPodsFirst(pods) {
			port, pname, err := podPort(p, spec)
			if err != nil {
				lastErr = err
				continue
			}
			return &pfResolved{pod: p, remotePort: port, portName: pname}, nil
		}
		if lastErr != nil {
			return nil, lastErr
		}
		return nil, failedPrecondition(fmt.Sprintf("no ready pod for %s %q", ref.GetKind().GetKind(), name))
	}
}

// servicePods lists the pods matching a Service's selector (live, from the API server).
func (s *Server) servicePods(ctx context.Context, cl *kube.Clients, svc *corev1.Service) ([]*corev1.Pod, error) {
	if len(svc.Spec.Selector) == 0 {
		return nil, failedPrecondition(fmt.Sprintf("service %q has no selector, so no pod to forward to", svc.Name))
	}
	list, err := cl.Typed.CoreV1().Pods(svc.Namespace).List(ctx, metav1.ListOptions{LabelSelector: labels.SelectorFromSet(svc.Spec.Selector).String()})
	if err != nil {
		return nil, toConnect(err)
	}
	out := make([]*corev1.Pod, 0, len(list.Items))
	for i := range list.Items {
		out = append(out, &list.Items[i])
	}
	return out, nil
}

// workloadPods lists a workload's pods through the Manager's `pods` Relation (the same walk as
// the Linked Panes), then GETs each one live to check its readiness.
func (s *Server) workloadPods(ctx context.Context, cl *kube.Clients, ref *ketuiv1.ResourceRef) ([]*corev1.Pod, error) {
	wctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	ch, err := s.opts.Manager.Watch(wctx, &ketuiv1.WatchRequest{
		Context:  ref.GetContext(),
		Selector: &ketuiv1.WatchRequest_Related{Related: &ketuiv1.RelatedSelector{From: ref, Relation: "pods"}},
	})
	if err != nil {
		return nil, toConnect(err)
	}
	var names []string
	seen := map[string]bool{}
collect:
	for {
		select {
		case <-wctx.Done():
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			break collect
		case ev, ok := <-ch:
			if !ok {
				break collect
			}
			switch ev.GetType() {
			case ketuiv1.WatchEvent_TYPE_ADDED, ketuiv1.WatchEvent_TYPE_MODIFIED:
				for _, sm := range ev.GetSummaries() {
					if n := sm.GetRef().GetName(); !seen[n] && sm.GetRef().GetNamespace() == ref.GetNamespace() {
						seen[n] = true
						names = append(names, n)
					}
				}
			case ketuiv1.WatchEvent_TYPE_SYNCED:
				break collect
			case ketuiv1.WatchEvent_TYPE_STATUS:
				st := ev.GetStatus()
				switch st.GetCode() {
				case ketuiv1.StreamStatus_CODE_FORBIDDEN:
					return nil, connect.NewError(connect.CodePermissionDenied, errors.New(st.GetMessage()))
				case ketuiv1.StreamStatus_CODE_NOT_FOUND:
					return nil, connect.NewError(connect.CodeNotFound, errors.New(st.GetMessage()))
				case ketuiv1.StreamStatus_CODE_AUTH_ERROR:
					return nil, connect.NewError(connect.CodeUnauthenticated, errors.New(st.GetMessage()))
				}
			}
		}
	}
	var out []*corev1.Pod
	for _, n := range names {
		p, err := cl.Typed.CoreV1().Pods(ref.GetNamespace()).Get(ctx, n, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			continue
		}
		if err != nil {
			return nil, toConnect(err)
		}
		out = append(out, p)
	}
	return out, nil
}

// pfPorts lists a target's forwardable ports for the dialog. For a Service, named target ports
// are resolved against `pod` when given.
func (s *Server) pfPorts(ctx context.Context, cl *kube.Clients, ref *ketuiv1.ResourceRef, kind pfKind, pod *corev1.Pod) ([]*ketuiv1.ForwardPort, error) {
	ns, name := ref.GetNamespace(), ref.GetName()
	fromSpec := func(spec *corev1.PodSpec) []*ketuiv1.ForwardPort {
		var out []*ketuiv1.ForwardPort
		for _, c := range spec.Containers {
			for _, cp := range c.Ports {
				proto := string(cp.Protocol)
				if proto == "" {
					proto = "TCP"
				}
				out = append(out, &ketuiv1.ForwardPort{Name: cp.Name, Port: cp.ContainerPort, Protocol: proto, Container: c.Name})
			}
		}
		return out
	}
	switch kind {
	case pfPod:
		p, err := cl.Typed.CoreV1().Pods(ns).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		return fromSpec(&p.Spec), nil
	case pfService:
		svc, err := cl.Typed.CoreV1().Services(ns).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		var out []*ketuiv1.ForwardPort
		for i := range svc.Spec.Ports {
			sp := &svc.Spec.Ports[i]
			proto := string(sp.Protocol)
			if proto == "" {
				proto = "TCP"
			}
			fp := &ketuiv1.ForwardPort{Name: sp.Name, Port: sp.Port, Protocol: proto}
			if sp.TargetPort.Type == intstr.String {
				fp.TargetPortName = sp.TargetPort.StrVal
				if pod != nil {
					if n, ok := containerPort(pod, sp.TargetPort.StrVal); ok {
						fp.TargetPort = n
					}
				}
			} else {
				fp.TargetPort = sp.TargetPort.IntVal
				if fp.TargetPort == 0 {
					fp.TargetPort = sp.Port
				}
			}
			out = append(out, fp)
		}
		return out, nil
	default:
		apps := cl.Typed.AppsV1()
		var spec *corev1.PodSpec
		switch ref.GetKind().GetKind() {
		case "Deployment":
			o, err := apps.Deployments(ns).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				return nil, err
			}
			spec = &o.Spec.Template.Spec
		case "StatefulSet":
			o, err := apps.StatefulSets(ns).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				return nil, err
			}
			spec = &o.Spec.Template.Spec
		case "DaemonSet":
			o, err := apps.DaemonSets(ns).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				return nil, err
			}
			spec = &o.Spec.Template.Spec
		default:
			o, err := apps.ReplicaSets(ns).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				return nil, err
			}
			spec = &o.Spec.Template.Spec
		}
		return fromSpec(spec), nil
	}
}
