package kube

import (
	"fmt"

	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/scheme"

	ketuiv1 "ketui/gen/ketui/v1"
)

// typedSummarizer fills the kind-specific parts of a Summary from an unstructured object.
type typedSummarizer func(s *ketuiv1.Summary, u *unstructured.Unstructured) error

var typedSummarizers = map[schema.GroupKind]typedSummarizer{
	{Group: "", Kind: "Pod"}:                      summarizePod,
	{Group: "apps", Kind: "Deployment"}:           summarizeDeployment,
	{Group: "apps", Kind: "ReplicaSet"}:           summarizeReplicaSet,
	{Group: "apps", Kind: "StatefulSet"}:          summarizeStatefulSet,
	{Group: "apps", Kind: "DaemonSet"}:            summarizeDaemonSet,
	{Group: "batch", Kind: "Job"}:                 summarizeJob,
	{Group: "batch", Kind: "CronJob"}:             summarizeCronJob,
	{Group: "", Kind: "Service"}:                  summarizeService,
	{Group: "", Kind: "Node"}:                     summarizeNode,
	{Group: "", Kind: "Event"}:                    summarizeEvent,
	{Group: "", Kind: "PersistentVolumeClaim"}:    summarizePVC,
	{Group: "", Kind: "PersistentVolume"}:         summarizePV,
	{Group: "", Kind: "Namespace"}:                summarizeNamespace,
	{Group: "networking.k8s.io", Kind: "Ingress"}: summarizeIngress,
}

// summarize builds the Summary of an object held by the cache: an *unstructured.Unstructured
// or a *metav1.PartialObjectMetadata (metadata-only informers).
func summarize(contextName string, ki *kindInfo, obj any) (*ketuiv1.Summary, error) {
	switch o := obj.(type) {
	case *unstructured.Unstructured:
		s := baseSummary(contextName, ki, o)
		if fn, ok := typedSummarizers[ki.gvk.GroupKind()]; ok {
			if err := fn(s, o); err != nil {
				return nil, fmt.Errorf("summarize %s %s/%s: %w", ki.gvk.Kind, o.GetNamespace(), o.GetName(), err)
			}
		} else {
			summarizeGeneric(s, ki, o)
		}
		return s, nil
	case *metav1.PartialObjectMetadata:
		return baseSummary(contextName, ki, o), nil
	case runtime.Object:
		u, err := toUnstructured(o)
		if err != nil {
			return nil, err
		}
		return summarize(contextName, ki, u)
	default:
		return nil, fmt.Errorf("%w: cannot summarize %T", ErrInvalidRequest, obj)
	}
}

// toUnstructured converts a typed object, filling apiVersion/kind from the client-go scheme
// when the object's TypeMeta is empty.
func toUnstructured(obj runtime.Object) (*unstructured.Unstructured, error) {
	if u, ok := obj.(*unstructured.Unstructured); ok {
		return u, nil
	}
	content, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
	if err != nil {
		return nil, err
	}
	u := &unstructured.Unstructured{Object: content}
	if u.GetKind() == "" {
		gvks, _, err := scheme.Scheme.ObjectKinds(obj)
		if err != nil || len(gvks) == 0 {
			return nil, fmt.Errorf("%w: unknown type %T", ErrInvalidRequest, obj)
		}
		u.SetAPIVersion(gvks[0].GroupVersion().String())
		u.SetKind(gvks[0].Kind)
	}
	return u, nil
}

func baseSummary(contextName string, ki *kindInfo, obj metav1.Object) *ketuiv1.Summary {
	s := &ketuiv1.Summary{
		Ref: &ketuiv1.ResourceRef{
			Context:   contextName,
			Kind:      ki.ref(),
			Namespace: obj.GetNamespace(),
			Name:      obj.GetName(),
			Uid:       string(obj.GetUID()),
		},
		ResourceVersion: obj.GetResourceVersion(),
		Created:         tsOf(obj.GetCreationTimestamp()),
		Labels:          copyMap(obj.GetLabels()),
		Deleting:        obj.GetDeletionTimestamp() != nil,
		Fields:          map[string]string{colAge: rfc3339(obj.GetCreationTimestamp().Time)},
	}
	for _, o := range obj.GetOwnerReferences() {
		gv := gvFromAPIVersion(o.APIVersion)
		s.Owners = append(s.Owners, &ketuiv1.OwnerRef{
			Kind:       &ketuiv1.KindRef{Group: gv.Group, Version: gv.Version, Kind: o.Kind},
			Name:       o.Name,
			Uid:        string(o.UID),
			Controller: o.Controller != nil && *o.Controller,
		})
	}
	return s
}

// summarizeGeneric is the Generic Summary: health and status from status.conditions (the first of
// healthConditions, else status.phase) or from a policy's own status (policyHealth), and fields from
// additionalPrinterColumns.
func summarizeGeneric(s *ketuiv1.Summary, ki *kindInfo, u *unstructured.Unstructured) {
	s.Health, s.Status = genericHealth(u.Object)
	if h, st, ok := policyHealth(u.Object); ok {
		s.Health, s.Status = h, st
	}
	printer, _, _ := ki.printer.get()
	for _, pc := range printer {
		s.Fields[pc.key] = pc.eval(u.Object)
	}
}

// healthConditions are the conditions that say how an object is doing, best first ("Programmed" is a
// Gateway's).
var healthConditions = []string{"Ready", "Available", "Programmed"}

func genericHealth(obj map[string]any) (ketuiv1.Health, string) {
	conds, _, _ := unstructured.NestedSlice(obj, "status", "conditions")
	phase, _, _ := unstructured.NestedString(obj, "status", "phase")
	for _, want := range healthConditions {
		for _, c := range conds {
			cm, ok := c.(map[string]any)
			if !ok || cm["type"] != want {
				continue
			}
			status, _ := cm["status"].(string)
			reason, _ := cm["reason"].(string)
			switch status {
			case "True":
				return hOK, firstNonEmpty(phase, want)
			case "False":
				return hError, firstNonEmpty(reason, "Not"+want)
			default:
				return hProgressing, firstNonEmpty(reason, "Unknown")
			}
		}
	}
	return hUnknown, phase
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// summarizeAny is Manager.Summarize: accepts typed, unstructured or metadata-only objects.
func (m *manager) summarizeAny(contextName string, obj any) (*ketuiv1.Summary, error) {
	var gvk schema.GroupVersionKind
	switch o := obj.(type) {
	case *unstructured.Unstructured:
		gvk = o.GroupVersionKind()
	case *metav1.PartialObjectMetadata:
		gvk = o.GroupVersionKind()
	case runtime.Object:
		u, err := toUnstructured(o)
		if err != nil {
			return nil, err
		}
		obj, gvk = u, u.GroupVersionKind()
	default:
		return nil, fmt.Errorf("%w: cannot summarize %T", ErrInvalidRequest, obj)
	}
	if gvk.Kind == "" {
		return nil, fmt.Errorf("%w: object has no kind", ErrInvalidRequest)
	}
	var ki *kindInfo
	if cs, err := m.ctxState(contextName); err == nil {
		ki = cs.kindByGVK(contextBackground(), gvk)
	} else if b := builtinByGVK(gvk); b != nil {
		ki = b
	}
	if ki == nil {
		ki = genericKindInfo(gvk, obj)
	}
	return summarize(contextName, ki, obj)
}

func genericKindInfo(gvk schema.GroupVersionKind, obj any) *kindInfo {
	namespaced := false
	if acc, err := meta.Accessor(obj); err == nil {
		namespaced = acc.GetNamespace() != ""
	}
	return &kindInfo{
		gvk: gvk,
		gvr: gvk.GroupVersion().WithResource(""),
		kind: &ketuiv1.Kind{Group: gvk.Group, Version: gvk.Version, Kind: gvk.Kind, Namespaced: namespaced,
			Columns: columnsFor(gvk.GroupKind())},
	}
}
