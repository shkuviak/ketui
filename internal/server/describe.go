package server

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	storagev1 "k8s.io/api/storage/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/kubectl/pkg/describe"

	ketuiv1 "ketui/gen/ketui/v1"
)

// describerFor returns kubectl's describer for a kind. Describers with exported fields are built on
// the Context's typed client; the others (Deployment, StatefulSet, CronJob, Ingress, HPA, ...) come
// from describe.DescriberFor with the Context's rest.Config (which carries its rate limiter).
func describerFor(gk schema.GroupKind, c kubernetes.Interface, cfg *rest.Config) (describe.ResourceDescriber, bool) {
	m := map[schema.GroupKind]describe.ResourceDescriber{
		{Group: corev1.GroupName, Kind: "Pod"}:                   &describe.PodDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "ReplicationController"}: &describe.ReplicationControllerDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "Secret"}:                &describe.SecretDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "Service"}:               &describe.ServiceDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "ServiceAccount"}:        &describe.ServiceAccountDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "Node"}:                  &describe.NodeDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "LimitRange"}:            &describe.LimitRangeDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "ResourceQuota"}:         &describe.ResourceQuotaDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "PersistentVolume"}:      &describe.PersistentVolumeDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "PersistentVolumeClaim"}: &describe.PersistentVolumeClaimDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "Namespace"}:             &describe.NamespaceDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "Endpoints"}:             &describe.EndpointsDescriber{Interface: c},
		{Group: corev1.GroupName, Kind: "ConfigMap"}:             &describe.ConfigMapDescriber{Interface: c},
		{Group: discoveryv1.GroupName, Kind: "EndpointSlice"}:    &describe.EndpointSliceDescriber{Interface: c},
		{Group: networkingv1.GroupName, Kind: "NetworkPolicy"}:   &describe.NetworkPolicyDescriber{Interface: c},
		{Group: batchv1.GroupName, Kind: "Job"}:                  &describe.JobDescriber{Interface: c},
		{Group: appsv1.GroupName, Kind: "DaemonSet"}:             &describe.DaemonSetDescriber{Interface: c},
		{Group: appsv1.GroupName, Kind: "ReplicaSet"}:            &describe.ReplicaSetDescriber{Interface: c},
		{Group: storagev1.GroupName, Kind: "StorageClass"}:       &describe.StorageClassDescriber{Interface: c},
		{Group: policyv1.GroupName, Kind: "PodDisruptionBudget"}: &describe.PodDisruptionBudgetDescriber{Interface: c},
		{Group: rbacv1.GroupName, Kind: "Role"}:                  &describe.RoleDescriber{Interface: c},
		{Group: rbacv1.GroupName, Kind: "ClusterRole"}:           &describe.ClusterRoleDescriber{Interface: c},
		{Group: rbacv1.GroupName, Kind: "RoleBinding"}:           &describe.RoleBindingDescriber{Interface: c},
		{Group: rbacv1.GroupName, Kind: "ClusterRoleBinding"}:    &describe.ClusterRoleBindingDescriber{Interface: c},
	}
	if d, ok := m[gk]; ok {
		return d, true
	}
	if cfg != nil {
		return describe.DescriberFor(gk, cfg)
	}
	return nil, false
}

func (s *Server) Describe(ctx context.Context, req *connect.Request[ketuiv1.DescribeRequest]) (*connect.Response[ketuiv1.DescribeResponse], error) {
	t, err := s.resolve(ctx, req.Msg.GetRef())
	if err != nil {
		return nil, err
	}
	gk := schema.GroupKind{Group: t.gvr.Group, Kind: t.kind.GetKind()}
	if d, ok := describerFor(gk, t.clients.Typed, t.clients.Config); ok {
		text, err := d.Describe(t.ns, t.ref.GetName(), describe.DescriberSettings{ShowEvents: true, ChunkSize: 500})
		if err == nil {
			return connect.NewResponse(&ketuiv1.DescribeResponse{Text: text}), nil
		}
		s.log.Debug("kubectl describer failed, using fallback", "kind", gk, "err", err)
	}
	text, err := s.describeFallback(ctx, t)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&ketuiv1.DescribeResponse{Text: text}), nil
}

// describeFallback renders the object as YAML followed by its related events.
func (s *Server) describeFallback(ctx context.Context, t *target) (string, error) {
	obj, err := t.ri.Get(ctx, t.ref.GetName(), getOpts)
	if err != nil {
		return "", toConnect(err)
	}
	y, err := toYAML(obj)
	if err != nil {
		return "", connect.NewError(connect.CodeInternal, err)
	}
	var b strings.Builder
	b.WriteString(y)
	b.WriteString("\nEvents:\n")
	sel := fields.OneTermEqualSelector("involvedObject.uid", string(obj.GetUID())).String()
	evs, err := t.clients.Typed.CoreV1().Events(t.ns).List(ctx, metav1.ListOptions{FieldSelector: sel})
	switch {
	case err != nil:
		fmt.Fprintf(&b, "  <unable to list events: %v>\n", err)
	case len(evs.Items) == 0:
		b.WriteString("  <none>\n")
	default:
		items := evs.Items
		sort.Slice(items, func(i, j int) bool { return eventTime(items[i]).Before(eventTime(items[j])) })
		fmt.Fprintf(&b, "  %-8s %-24s %-8s %s\n", "Type", "Reason", "Age", "Message")
		for _, e := range items {
			age := "<unknown>"
			if ts := eventTime(e); !ts.IsZero() {
				age = s.opts.Now().Sub(ts).Round(time.Second).String()
			}
			fmt.Fprintf(&b, "  %-8s %-24s %-8s %s\n", e.Type, e.Reason, age, strings.TrimSpace(e.Message))
		}
	}
	return b.String(), nil
}

func eventTime(e corev1.Event) time.Time {
	switch {
	case !e.LastTimestamp.IsZero():
		return e.LastTimestamp.Time
	case !e.EventTime.IsZero():
		return e.EventTime.Time
	default:
		return e.CreationTimestamp.Time
	}
}
