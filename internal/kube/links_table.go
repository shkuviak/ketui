package kube

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// The link Relations of each kind (technical-specs §6.4). To give a kind linked objects, add an entry
// to linkRelations: the engine (links.go), Layout validation and the Frontend follow from it.

const (
	gatewayGroup = "gateway.networking.k8s.io"
	envoyGroup   = "gateway.envoyproxy.io"
)

var (
	gkGateway     = schema.GroupKind{Group: gatewayGroup, Kind: "Gateway"}
	gkListenerSet = schema.GroupKind{Group: gatewayGroup, Kind: "ListenerSet"}
	gkHTTPRoute   = schema.GroupKind{Group: gatewayGroup, Kind: "HTTPRoute"}
	gkGRPCRoute   = schema.GroupKind{Group: gatewayGroup, Kind: "GRPCRoute"}
	gkTLSRoute    = schema.GroupKind{Group: gatewayGroup, Kind: "TLSRoute"}

	gkBackendTLSPolicy     = schema.GroupKind{Group: gatewayGroup, Kind: "BackendTLSPolicy"}
	gkSecurityPolicy       = schema.GroupKind{Group: envoyGroup, Kind: "SecurityPolicy"}
	gkBackendTrafficPolicy = schema.GroupKind{Group: envoyGroup, Kind: "BackendTrafficPolicy"}
	gkClientTrafficPolicy  = schema.GroupKind{Group: envoyGroup, Kind: "ClientTrafficPolicy"}
	gkEnvoyExtensionPolicy = schema.GroupKind{Group: envoyGroup, Kind: "EnvoyExtensionPolicy"}
)

// Policy kinds by what they can target. Another controller's policies are entries here; the kinds a
// cluster doesn't have are skipped.
var (
	routePolicies   = []schema.GroupKind{gkSecurityPolicy, gkBackendTrafficPolicy, gkEnvoyExtensionPolicy}
	gatewayPolicies = []schema.GroupKind{gkSecurityPolicy, gkBackendTrafficPolicy, gkEnvoyExtensionPolicy, gkClientTrafficPolicy}
	backendPolicies = []schema.GroupKind{gkBackendTLSPolicy, gkBackendTrafficPolicy}
)

// linkRelation is a Relation to objects that specs name. It has either refs or policies.
type linkRelation struct {
	name string
	// refs are the objects the spec of the `from` object names.
	refs func(u *unstructured.Unstructured) []objectRef
	// policies are where to look for the policies that affect the `from` object.
	policies []policySource
}

// policySource is a set of targets, and the kinds of policies attached to them.
type policySource struct {
	of    string // a refs Relation of the `from` object; "" = the object itself
	kinds []schema.GroupKind
}

var routeLinks = []linkRelation{
	{name: relPolicies, policies: []policySource{
		{of: "", kinds: routePolicies},
		{of: relGateways, kinds: gatewayPolicies},
		{of: relBackends, kinds: backendPolicies},
	}},
	{name: relBackends, refs: routeBackends},
	{name: relGateways, refs: routeParents},
}

// podLinks are what a pod, or the pod template of a workload, uses.
var podLinks = []linkRelation{
	{name: relConfigMaps, refs: podRefs(gkConfigMap)},
	{name: relSecrets, refs: podRefs(gkSecret)},
	{name: relPVCs, refs: podRefs(gkPVC)},
}

var linkRelations = map[schema.GroupKind][]linkRelation{
	gkPod:         append([]linkRelation{{name: relNode, refs: namedAt(gkNode, "spec", "nodeName")}}, podLinks...),
	gkDeployment:  podLinks,
	gkReplicaSet:  podLinks,
	gkStatefulSet: podLinks,
	gkDaemonSet:   podLinks,
	gkJob:         podLinks,
	gkCronJob:     podLinks,
	gkPVC:         {{name: relPV, refs: namedAt(gkPV, "spec", "volumeName")}},
	gkHPA:         {{name: relTarget, refs: scaleTarget}},
	gkHTTPRoute:   routeLinks,
	gkGRPCRoute:   routeLinks,
	gkTLSRoute:    routeLinks,
	gkListenerSet: {{name: relGateways, refs: listenerSetParent}},
}

// sectionWords say what a `sectionName` is in each kind ("section" for the others).
var sectionWords = map[schema.GroupKind]string{
	gkGateway: "listener", gkListenerSet: "listener", gkService: "port",
	gkHTTPRoute: "rule", gkGRPCRoute: "rule", gkTLSRoute: "rule",
}

// viaColumn says why a policy is in the list.
func viaColumn() *ketuiv1.Column { return col(fieldVia, "Via", tStr, 0) }

// ---------- core references ----------

// namedAt reads the name of a cluster-scoped object at a path.
func namedAt(gk schema.GroupKind, path ...string) func(*unstructured.Unstructured) []objectRef {
	return func(u *unstructured.Unstructured) []objectRef {
		if name := nestedString(u, path...); name != "" {
			return []objectRef{{gk: gk, name: name}}
		}
		return nil
	}
}

// podRefs reads the objects of one kind that a pod spec uses.
func podRefs(gk schema.GroupKind) func(*unstructured.Unstructured) []objectRef {
	return func(u *unstructured.Unstructured) []objectRef {
		var out []objectRef
		for _, v := range volumeRefsFromSpec(podTemplateSpec(u.GroupVersionKind().GroupKind(), u)) {
			if v.kind == gk.Kind {
				out = append(out, objectRef{gk: gk, ns: u.GetNamespace(), name: v.name, optional: v.optional})
			}
		}
		return out
	}
}

// scaleTarget is the workload an HPA scales.
func scaleTarget(u *unstructured.Unstructured) []objectRef {
	t, _, _ := unstructured.NestedMap(u.Object, "spec", "scaleTargetRef")
	return appendRef(nil, t, schema.GroupKind{}, u.GetNamespace())
}

// ---------- Gateway API references ----------

// routeParents are what a route attaches to: Gateways, ListenerSets, or Services in a mesh.
func routeParents(u *unstructured.Unstructured) []objectRef {
	var out []objectRef
	for _, p := range mapsAt(u.Object, "spec", "parentRefs") {
		out = appendRef(out, p, gkGateway, u.GetNamespace())
	}
	return out
}

func listenerSetParent(u *unstructured.Unstructured) []objectRef {
	p, _, _ := unstructured.NestedMap(u.Object, "spec", "parentRef")
	return appendRef(nil, p, gkGateway, u.GetNamespace())
}

// routeBackends are where a route sends requests, the copies made by RequestMirror filters included.
func routeBackends(u *unstructured.Unstructured) []objectRef {
	var out []objectRef
	mirrors := func(m map[string]any) {
		for _, f := range mapsAt(m, "filters") {
			b, _, _ := unstructured.NestedMap(f, "requestMirror", "backendRef")
			out = appendRef(out, b, gkService, u.GetNamespace())
		}
	}
	for _, rule := range mapsAt(u.Object, "spec", "rules") {
		for _, b := range mapsAt(rule, "backendRefs") {
			out = appendRef(out, b, gkService, u.GetNamespace())
			mirrors(b)
		}
		mirrors(rule)
	}
	return out
}
