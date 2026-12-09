package kube

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	ketuiv1 "ketui/gen/ketui/v1"
)

func summarizeService(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[corev1.Service](u)
	if err != nil {
		return err
	}
	typ := string(o.Spec.Type)
	if typ == "" {
		typ = string(corev1.ServiceTypeClusterIP)
	}
	var external []string
	for _, in := range o.Status.LoadBalancer.Ingress {
		external = append(external, firstNonEmpty(in.IP, in.Hostname))
	}
	external = append(external, o.Spec.ExternalIPs...)
	s.Health, s.Status = hOK, typ
	if o.Spec.Type == corev1.ServiceTypeLoadBalancer && len(o.Status.LoadBalancer.Ingress) == 0 {
		s.Health, s.Status = hProgressing, "Pending"
		if len(external) == 0 {
			external = []string{"<pending>"}
		}
	}
	if o.Spec.Type == corev1.ServiceTypeExternalName {
		external = append(external, o.Spec.ExternalName)
	}
	var cols, detail []string
	for _, p := range o.Spec.Ports {
		proto := string(p.Protocol)
		if proto == "" {
			proto = "TCP"
		}
		if p.NodePort != 0 {
			cols = append(cols, fmt.Sprintf("%d:%d/%s", p.Port, p.NodePort, proto))
		} else {
			cols = append(cols, fmt.Sprintf("%d/%s", p.Port, proto))
		}
		d := fmt.Sprintf("%d/%s", p.Port, proto)
		if t := p.TargetPort.String(); t != "" && t != "0" {
			d += "->" + t
		}
		detail = append(detail, d)
	}
	s.Fields["type"] = typ
	s.Fields["cluster_ip"] = o.Spec.ClusterIP
	s.Fields["external_ip"] = joinOr(external, "<none>")
	s.Fields["ports"] = joinOr(cols, "<none>")
	s.Detail = &ketuiv1.Summary_Service{Service: &ketuiv1.ServiceDetail{
		Type: typ, ClusterIp: o.Spec.ClusterIP, Selector: copyMap(o.Spec.Selector), Ports: detail,
	}}
	return nil
}

func nodeRoles(labels map[string]string) []string {
	var roles []string
	for k, v := range labels {
		switch {
		case strings.HasPrefix(k, "node-role.kubernetes.io/"):
			if r := strings.TrimPrefix(k, "node-role.kubernetes.io/"); r != "" {
				roles = append(roles, r)
			}
		case k == "kubernetes.io/role" && v != "":
			roles = append(roles, v)
		}
	}
	sort.Strings(roles)
	return roles
}

func summarizeNode(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[corev1.Node](u)
	if err != nil {
		return err
	}
	ready := false
	health := hError
	status := "NotReady"
	var pressure []string
	for _, c := range o.Status.Conditions {
		switch c.Type {
		case corev1.NodeReady:
			if c.Status == corev1.ConditionTrue {
				ready, health, status = true, hOK, "Ready"
			} else if c.Status == corev1.ConditionUnknown {
				status = "Unknown"
			}
		case corev1.NodeMemoryPressure, corev1.NodeDiskPressure, corev1.NodePIDPressure:
			if c.Status == corev1.ConditionTrue {
				pressure = append(pressure, string(c.Type))
			}
		}
	}
	if len(pressure) > 0 {
		health = worst(health, hWarning)
		status += "," + strings.Join(pressure, ",")
	}
	if o.Spec.Unschedulable {
		status += ",SchedulingDisabled"
	}
	roles := nodeRoles(o.Labels)
	internalIP := ""
	for _, a := range o.Status.Addresses {
		if a.Type == corev1.NodeInternalIP {
			internalIP = a.Address
			break
		}
	}
	alloc := &ketuiv1.ResourceAmounts{}
	if q, ok := o.Status.Allocatable[corev1.ResourceCPU]; ok {
		alloc.CpuMillis = q.MilliValue()
	}
	if q, ok := o.Status.Allocatable[corev1.ResourceMemory]; ok {
		alloc.MemoryBytes = q.Value()
	}
	s.Health, s.Status = health, status
	s.Fields["status"] = status
	s.Fields["roles"] = joinOr(roles, "<none>")
	s.Fields["version"] = o.Status.NodeInfo.KubeletVersion
	s.Fields["internal_ip"] = internalIP
	s.Detail = &ketuiv1.Summary_Node{Node: &ketuiv1.NodeDetail{
		Ready: ready, Unschedulable: o.Spec.Unschedulable, Roles: roles,
		KubeletVersion: o.Status.NodeInfo.KubeletVersion, Allocatable: alloc,
	}}
	return nil
}

func summarizeEvent(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[corev1.Event](u)
	if err != nil {
		return err
	}
	last := o.LastTimestamp.Time
	if last.IsZero() && o.Series != nil {
		last = o.Series.LastObservedTime.Time
	}
	if last.IsZero() {
		last = o.EventTime.Time
	}
	if last.IsZero() {
		last = o.CreationTimestamp.Time
	}
	first := o.FirstTimestamp.Time
	if first.IsZero() {
		first = o.EventTime.Time
	}
	if first.IsZero() || first.After(last) {
		first = last
	}
	count := o.Count
	if count == 0 && o.Series != nil {
		count = o.Series.Count
	}
	if count == 0 {
		count = 1
	}
	s.Health = hOK
	if o.Type == corev1.EventTypeWarning {
		s.Health = hWarning
	}
	s.Status = o.Reason
	io := o.InvolvedObject
	gv := gvFromAPIVersion(io.APIVersion)
	s.Fields["last_seen"] = rfc3339(last)
	s.Fields["type"] = o.Type
	s.Fields["reason"] = o.Reason
	s.Fields["object"] = strings.ToLower(io.Kind) + "/" + io.Name
	s.Fields["message"] = strings.TrimSpace(o.Message)
	s.Fields["count"] = strconv.Itoa(int(count))
	s.Detail = &ketuiv1.Summary_Event{Event: &ketuiv1.EventDetail{
		Type: o.Type, Reason: o.Reason, Message: strings.TrimSpace(o.Message), Count: count,
		LastSeen: tsOfTime(last), FirstSeen: tsOfTime(first),
		Involved: &ketuiv1.ResourceRef{
			Context:   s.GetRef().GetContext(),
			Kind:      &ketuiv1.KindRef{Group: gv.Group, Version: gv.Version, Kind: io.Kind},
			Namespace: io.Namespace, Name: io.Name, Uid: string(io.UID),
		},
	}}
	return nil
}

func accessModes(modes []corev1.PersistentVolumeAccessMode) string {
	var out []string
	for _, m := range modes {
		switch m {
		case corev1.ReadWriteOnce:
			out = append(out, "RWO")
		case corev1.ReadOnlyMany:
			out = append(out, "ROX")
		case corev1.ReadWriteMany:
			out = append(out, "RWX")
		case corev1.ReadWriteOncePod:
			out = append(out, "RWOP")
		default:
			out = append(out, string(m))
		}
	}
	return strings.Join(out, ",")
}

func summarizePVC(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[corev1.PersistentVolumeClaim](u)
	if err != nil {
		return err
	}
	phase := string(o.Status.Phase)
	switch o.Status.Phase {
	case corev1.ClaimBound:
		s.Health = hOK
	case corev1.ClaimPending:
		s.Health = hProgressing
	case corev1.ClaimLost:
		s.Health = hError
	}
	if o.DeletionTimestamp != nil {
		phase = "Terminating"
	}
	s.Status = phase
	s.Fields["status"] = phase
	s.Fields["volume"] = o.Spec.VolumeName
	s.Fields["capacity"] = ""
	if q, ok := o.Status.Capacity[corev1.ResourceStorage]; ok {
		s.Fields["capacity"] = q.String()
	}
	s.Fields["access_modes"] = accessModes(o.Status.AccessModes)
	s.Fields["storage_class"] = ""
	if o.Spec.StorageClassName != nil {
		s.Fields["storage_class"] = *o.Spec.StorageClassName
	}
	return nil
}

func summarizePV(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[corev1.PersistentVolume](u)
	if err != nil {
		return err
	}
	switch o.Status.Phase {
	case corev1.VolumeAvailable, corev1.VolumeBound:
		s.Health = hOK
	case corev1.VolumePending:
		s.Health = hProgressing
	case corev1.VolumeReleased:
		s.Health = hWarning
	case corev1.VolumeFailed:
		s.Health = hError
	}
	s.Status = string(o.Status.Phase)
	s.Fields["status"] = s.Status
	s.Fields["capacity"] = ""
	if q, ok := o.Spec.Capacity[corev1.ResourceStorage]; ok {
		s.Fields["capacity"] = q.String()
	}
	s.Fields["access_modes"] = accessModes(o.Spec.AccessModes)
	s.Fields["reclaim_policy"] = string(o.Spec.PersistentVolumeReclaimPolicy)
	s.Fields["claim"] = ""
	if c := o.Spec.ClaimRef; c != nil {
		s.Fields["claim"] = c.Namespace + "/" + c.Name
	}
	s.Fields["storage_class"] = o.Spec.StorageClassName
	return nil
}

func summarizeNamespace(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	phase, _, _ := unstructured.NestedString(u.Object, "status", "phase")
	s.Status = phase
	switch phase {
	case "Active":
		s.Health = hOK
	case "Terminating":
		s.Health = hProgressing
	}
	s.Fields["status"] = phase
	return nil
}

func summarizeConfigMap(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	data, _, _ := unstructured.NestedMap(u.Object, "data")
	bin, _, _ := unstructured.NestedMap(u.Object, "binaryData")
	s.Fields["data"] = strconv.Itoa(len(data) + len(bin))
	return nil
}

func summarizeIngress(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[networkingv1.Ingress](u)
	if err != nil {
		return err
	}
	var hosts []string
	for _, r := range o.Spec.Rules {
		hosts = append(hosts, firstNonEmpty(r.Host, "*"))
	}
	var addrs []string
	for _, in := range o.Status.LoadBalancer.Ingress {
		addrs = append(addrs, firstNonEmpty(in.IP, in.Hostname))
	}
	ports := "80"
	if len(o.Spec.TLS) > 0 {
		ports = "80,443"
	}
	s.Health, s.Status = hOK, "Ready"
	if len(addrs) == 0 {
		s.Health, s.Status = hProgressing, "Pending"
	}
	s.Fields["class"] = ""
	if o.Spec.IngressClassName != nil {
		s.Fields["class"] = *o.Spec.IngressClassName
	}
	s.Fields["hosts"] = joinOr(hosts, "*")
	s.Fields["address"] = strings.Join(addrs, ",")
	s.Fields["ports"] = ports
	return nil
}
