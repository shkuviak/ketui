package kube

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"

	ketuiv1 "ketui/gen/ketui/v1"
)

// discoveryTTL is how long discovery results (and the CRD columns derived from them) are cached.
const discoveryTTL = 10 * time.Minute

// kindInfo is everything the engine knows about one kind of one Context.
type kindInfo struct {
	gvr     schema.GroupVersionResource
	gvk     schema.GroupVersionKind
	kind    *ketuiv1.Kind // immutable once built
	printer []*printerColumn
}

func (k *kindInfo) ref() *ketuiv1.KindRef {
	return &ketuiv1.KindRef{Group: k.gvk.Group, Version: k.gvk.Version, Kind: k.gvk.Kind}
}

// builtin describes a kind the engine knows without discovery.
type builtin struct {
	gvr        schema.GroupVersionResource
	kind       string
	namespaced bool
	short      []string
	core       bool
}

var (
	gvrPods        = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	gvrEvents      = schema.GroupVersionResource{Version: "v1", Resource: "events"}
	gvrNodes       = schema.GroupVersionResource{Version: "v1", Resource: "nodes"}
	gvrNamespaces  = schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}
	gvrServices    = schema.GroupVersionResource{Version: "v1", Resource: "services"}
	gvrConfigMaps  = schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	gvrSecrets     = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	gvrPVCs        = schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumeclaims"}
	gvrPVs         = schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumes"}
	gvrDeployments = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	gvrReplicaSets = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}
	gvrStatefulSet = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}
	gvrDaemonSets  = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}
	gvrJobs        = schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}
	gvrCronJobs    = schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}
	gvrIngresses   = schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}
	gvrCRDs        = schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}
)

var builtins = []builtin{
	{gvrPods, "Pod", true, []string{"po"}, true},
	{gvrEvents, "Event", true, []string{"ev"}, true},
	{gvrNodes, "Node", false, []string{"no"}, true},
	{gvrNamespaces, "Namespace", false, []string{"ns"}, true},
	{gvrServices, "Service", true, []string{"svc"}, true},
	{gvrConfigMaps, "ConfigMap", true, []string{"cm"}, true},
	{gvrSecrets, "Secret", true, nil, true},
	{gvrPVCs, "PersistentVolumeClaim", true, []string{"pvc"}, true},
	{gvrDeployments, "Deployment", true, []string{"deploy"}, true},
	{gvrReplicaSets, "ReplicaSet", true, []string{"rs"}, true},
	{gvrStatefulSet, "StatefulSet", true, []string{"sts"}, true},
	{gvrDaemonSets, "DaemonSet", true, []string{"ds"}, true},
	{gvrJobs, "Job", true, nil, true},
	{gvrCronJobs, "CronJob", true, []string{"cj"}, true},
	{gvrPVs, "PersistentVolume", false, []string{"pv"}, false},
	{gvrIngresses, "Ingress", true, []string{"ing"}, false},
}

// coreGVRs are the kinds watched eagerly while a Context is warm.
var coreGVRs = func() map[schema.GroupVersionResource]bool {
	m := map[schema.GroupVersionResource]bool{}
	for _, b := range builtins {
		if b.core {
			m[b.gvr] = true
		}
	}
	return m
}()

var allVerbs = []string{"get", "list", "watch", "create", "update", "patch", "delete"}

func builtinKindInfo(b builtin) *kindInfo {
	gvk := b.gvr.GroupVersion().WithKind(b.kind)
	return &kindInfo{
		gvr: b.gvr, gvk: gvk,
		kind: &ketuiv1.Kind{
			Group: b.gvr.Group, Version: b.gvr.Version, Kind: b.kind, Resource: b.gvr.Resource,
			Namespaced: b.namespaced, ShortNames: b.short, Verbs: allVerbs, Core: b.core,
			Columns:      columnsFor(gvk.GroupKind(), nil),
			Capabilities: capabilitiesOf(gvk.GroupKind(), builtinSubresources[gvk.GroupKind()]),
		},
	}
}

func builtinByGVR(gvr schema.GroupVersionResource) *kindInfo {
	for _, b := range builtins {
		if b.gvr == gvr {
			return builtinKindInfo(b)
		}
	}
	return nil
}

func builtinByGVK(gvk schema.GroupVersionKind) *kindInfo {
	for _, b := range builtins {
		if b.gvr.Group == gvk.Group && b.kind == gvk.Kind && (gvk.Version == "" || gvk.Version == b.gvr.Version) {
			return builtinKindInfo(b)
		}
	}
	return nil
}

func columnsFor(gk schema.GroupKind, crd []*ketuiv1.Column) []*ketuiv1.Column {
	if c, ok := typedColumns[gk]; ok {
		return c
	}
	if crd != nil {
		return crd
	}
	return []*ketuiv1.Column{ageCol()}
}

// kindCache holds one Context's discovery results.
type kindCache struct {
	mu      sync.Mutex
	fetched time.Time
	kinds   []*kindInfo
	err     error
}

// discoverKinds runs discovery (plus a CRD list for printer columns).
func discoverKinds(ctx context.Context, cl *ctxClients) ([]*kindInfo, error) {
	lists, err := discovery.ServerPreferredResources(cl.pub.Discovery)
	if len(lists) == 0 && err != nil {
		return nil, err
	}
	crdCols := listCRDColumns(ctx, cl)
	subresources := listSubresources(cl.pub.Discovery)
	var out []*kindInfo
	for _, l := range lists {
		if l == nil {
			continue
		}
		gv, perr := schema.ParseGroupVersion(l.GroupVersion)
		if perr != nil {
			continue
		}
		for _, r := range l.APIResources {
			if strings.Contains(r.Name, "/") {
				continue
			}
			g, v := gv.Group, gv.Version
			if r.Group != "" {
				g = r.Group
			}
			if r.Version != "" {
				v = r.Version
			}
			gvr := schema.GroupVersionResource{Group: g, Version: v, Resource: r.Name}
			gvk := gvr.GroupVersion().WithKind(r.Kind)
			ki := &kindInfo{gvr: gvr, gvk: gvk}
			var cols []*ketuiv1.Column
			if pc, ok := crdCols[gvk]; ok {
				ki.printer, cols = compilePrinterColumns(pc)
			}
			ki.kind = &ketuiv1.Kind{
				Group: g, Version: v, Kind: r.Kind, Resource: r.Name, Namespaced: r.Namespaced,
				ShortNames: r.ShortNames, Verbs: []string(r.Verbs), Core: coreGVRs[gvr],
				Columns:      columnsFor(gvk.GroupKind(), cols),
				Capabilities: capabilitiesOf(gvk.GroupKind(), subresources[gvr.GroupResource()]),
			}
			out = append(out, ki)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].gvk.Group != out[j].gvk.Group {
			return out[i].gvk.Group < out[j].gvk.Group
		}
		return out[i].gvk.Kind < out[j].gvk.Kind
	})
	return out, nil
}

// listSubresources maps each resource to its subresources ("deployments" → {"scale", "status"}).
// ServerPreferredResources drops subresources, so they come from the full listing, which the
// memory-cached discovery client has already fetched. Failed groups are skipped.
func listSubresources(d discovery.DiscoveryInterface) map[schema.GroupResource]map[string]bool {
	out := map[schema.GroupResource]map[string]bool{}
	_, lists, _ := d.ServerGroupsAndResources()
	for _, l := range lists {
		if l == nil {
			continue
		}
		gv, err := schema.ParseGroupVersion(l.GroupVersion)
		if err != nil {
			continue
		}
		for _, r := range l.APIResources {
			res, sub, ok := strings.Cut(r.Name, "/")
			if !ok {
				continue
			}
			gr := schema.GroupResource{Group: gv.Group, Resource: res}
			if out[gr] == nil {
				out[gr] = map[string]bool{}
			}
			out[gr][sub] = true
		}
	}
	return out
}

// listCRDColumns reads additionalPrinterColumns of every CRD version. Failures (e.g. RBAC) are
// ignored: custom resources then only get the age column.
func listCRDColumns(ctx context.Context, cl *ctxClients) map[schema.GroupVersionKind][]crdColumn {
	out := map[schema.GroupVersionKind][]crdColumn{}
	list, err := cl.pub.Dynamic.Resource(gvrCRDs).List(ctx, metav1.ListOptions{})
	if err != nil {
		return out
	}
	for _, item := range list.Items {
		group, _, _ := unstructured.NestedString(item.Object, "spec", "group")
		kind, _, _ := unstructured.NestedString(item.Object, "spec", "names", "kind")
		versions, _, _ := unstructured.NestedSlice(item.Object, "spec", "versions")
		for _, v := range versions {
			vm, ok := v.(map[string]any)
			if !ok {
				continue
			}
			name, _ := vm["name"].(string)
			var cols []crdColumn
			raw, _ := vm["additionalPrinterColumns"].([]any)
			for _, c := range raw {
				cm, ok := c.(map[string]any)
				if !ok {
					continue
				}
				cc := crdColumn{}
				cc.Name, _ = cm["name"].(string)
				cc.Type, _ = cm["type"].(string)
				cc.JSONPath, _ = cm["jsonPath"].(string)
				cc.Priority = int32(toInt64(cm["priority"]))
				cols = append(cols, cc)
			}
			out[schema.GroupVersionKind{Group: group, Version: name, Kind: kind}] = cols
		}
	}
	return out
}

// kindsOf returns the Context's kinds, refreshing discovery when the TTL expired.
func (cs *ctxState) kindsOf(ctx context.Context, force bool) ([]*kindInfo, error) {
	kc := &cs.kinds
	kc.mu.Lock()
	defer kc.mu.Unlock()
	now := cs.m.clock.Now()
	if !force && kc.kinds != nil && now.Sub(kc.fetched) < discoveryTTL {
		return kc.kinds, nil
	}
	cl, err := cs.clients()
	if err != nil {
		return nil, err
	}
	if kc.kinds != nil || force {
		cl.pub.Discovery.Invalidate()
	}
	kinds, err := discoverKinds(ctx, cl)
	if err != nil {
		if kc.kinds != nil {
			return kc.kinds, nil // keep stale results over none
		}
		return nil, err
	}
	kc.kinds, kc.fetched, kc.err = kinds, now, nil
	return kinds, nil
}

// cachedKinds returns discovery results if they were already fetched, without any network call.
func (cs *ctxState) cachedKinds() []*kindInfo {
	cs.kinds.mu.Lock()
	defer cs.kinds.mu.Unlock()
	return cs.kinds.kinds
}

func matchKind(ki *kindInfo, k *ketuiv1.KindRef) bool {
	if ki.gvk.Group != k.GetGroup() {
		return false
	}
	if k.GetVersion() != "" && k.GetVersion() != ki.gvk.Version {
		return false
	}
	name := strings.ToLower(k.GetKind())
	if strings.ToLower(ki.gvk.Kind) == name || ki.gvr.Resource == name {
		return true
	}
	for _, s := range ki.kind.GetShortNames() {
		if s == name {
			return true
		}
	}
	return false
}

// resolve finds a kind by KindRef. A version that is not the preferred one is honoured by
// re-targeting the preferred kind's resource to that version.
func (cs *ctxState) resolve(ctx context.Context, k *ketuiv1.KindRef) (*kindInfo, error) {
	if k == nil || k.GetKind() == "" {
		return nil, fmt.Errorf("%w: empty kind", ErrInvalidRequest)
	}
	find := func(kinds []*kindInfo) *kindInfo {
		loose := &ketuiv1.KindRef{Group: k.GetGroup(), Kind: k.GetKind()}
		for _, ki := range kinds {
			if matchKind(ki, k) {
				return ki
			}
		}
		if k.GetVersion() == "" {
			return nil
		}
		for _, ki := range kinds {
			if matchKind(ki, loose) {
				return withVersion(ki, k.GetVersion())
			}
		}
		return nil
	}
	kinds, err := cs.kindsOf(ctx, false)
	if err == nil {
		if ki := find(kinds); ki != nil {
			return ki, nil
		}
		// A CRD may have been added since the last discovery.
		if kinds, err = cs.kindsOf(ctx, true); err == nil {
			if ki := find(kinds); ki != nil {
				return ki, nil
			}
		}
	}
	// Discovery failed (cluster unreachable?): builtin kinds still resolve.
	var bk []*kindInfo
	for _, b := range builtins {
		bk = append(bk, builtinKindInfo(b))
	}
	if ki := find(bk); ki != nil {
		return ki, nil
	}
	if err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("%w: %s", ErrKindNotFound, kindString(k))
}

func withVersion(ki *kindInfo, version string) *kindInfo {
	cp := *ki
	cp.gvr.Version = version
	cp.gvk.Version = version
	cp.kind = cloneKind(ki.kind)
	cp.kind.Version = version
	return &cp
}

func cloneKind(k *ketuiv1.Kind) *ketuiv1.Kind {
	return &ketuiv1.Kind{
		Group: k.Group, Version: k.Version, Kind: k.Kind, Resource: k.Resource, Namespaced: k.Namespaced,
		ShortNames: k.ShortNames, Verbs: k.Verbs, Core: k.Core, Columns: k.Columns,
		Capabilities: k.Capabilities,
	}
}

// kindByGVK finds a kind from an apiVersion/kind pair (owner references, involved objects).
func (cs *ctxState) kindByGVK(ctx context.Context, gvk schema.GroupVersionKind) *kindInfo {
	if ki := builtinByGVK(gvk); ki != nil {
		return ki
	}
	kinds := cs.cachedKinds()
	if kinds == nil {
		kinds, _ = cs.kindsOf(ctx, false)
	}
	for _, ki := range kinds {
		if ki.gvk.Group == gvk.Group && ki.gvk.Kind == gvk.Kind {
			if gvk.Version != "" && gvk.Version != ki.gvk.Version {
				return withVersion(ki, gvk.Version)
			}
			return ki
		}
	}
	return nil
}

// kindByGVR finds a kind by resource, preferring discovery (printer columns) over builtins.
func (cs *ctxState) kindByGVR(gvr schema.GroupVersionResource) *kindInfo {
	for _, ki := range cs.cachedKinds() {
		if ki.gvr == gvr {
			return ki
		}
	}
	return builtinByGVR(gvr)
}

func kindString(k *ketuiv1.KindRef) string {
	if k.GetGroup() == "" {
		return k.GetKind()
	}
	return k.GetKind() + "." + k.GetGroup()
}
