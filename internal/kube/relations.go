package kube

import (
	"context"
	"maps"
	"slices"

	"google.golang.org/protobuf/proto"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Relation names (technical-specs §6.4).
const (
	relOwner      = "owner"
	relOwned      = "owned"
	relEvents     = "events"
	relPods       = "pods"
	relNode       = "node"
	relServices   = "services"
	relConfigMaps = "configmaps"
	relSecrets    = "secrets"
	relPVCs       = "pvcs"
	relPV         = "pv"
	relPolicies   = "policies"
	relBackends   = "backends"
	relGateways   = "gateways"
)

var relationMeta = map[string]struct {
	title   string
	target  *ketuiv1.KindRef  // nil = its members can be of several kinds
	columns []*ketuiv1.Column // what the Relation says about its members, besides their own columns
}{
	relOwner:      {title: "Owner"},
	relOwned:      {title: "Owned"},
	relEvents:     {title: "Events", target: &ketuiv1.KindRef{Version: "v1", Kind: "Event"}},
	relPods:       {title: "Pods", target: &ketuiv1.KindRef{Version: "v1", Kind: "Pod"}},
	relNode:       {title: "Node", target: &ketuiv1.KindRef{Version: "v1", Kind: "Node"}},
	relServices:   {title: "Services", target: &ketuiv1.KindRef{Version: "v1", Kind: "Service"}},
	relConfigMaps: {title: "ConfigMaps", target: &ketuiv1.KindRef{Version: "v1", Kind: "ConfigMap"}},
	relSecrets:    {title: "Secrets", target: &ketuiv1.KindRef{Version: "v1", Kind: "Secret"}},
	relPVCs:       {title: "PVCs", target: &ketuiv1.KindRef{Version: "v1", Kind: "PersistentVolumeClaim"}},
	relPV:         {title: "PV", target: &ketuiv1.KindRef{Version: "v1", Kind: "PersistentVolume"}},
	relPolicies:   {title: "Policies", columns: []*ketuiv1.Column{viaColumn()}},
	relBackends:   {title: "Backends"},
	relGateways:   {title: "Gateways"},
}

var (
	gkPod         = schema.GroupKind{Kind: "Pod"}
	gkService     = schema.GroupKind{Kind: "Service"}
	gkNode        = schema.GroupKind{Kind: "Node"}
	gkConfigMap   = schema.GroupKind{Kind: "ConfigMap"}
	gkSecret      = schema.GroupKind{Kind: "Secret"}
	gkPVC         = schema.GroupKind{Kind: "PersistentVolumeClaim"}
	gkDeployment  = schema.GroupKind{Group: "apps", Kind: "Deployment"}
	gkReplicaSet  = schema.GroupKind{Group: "apps", Kind: "ReplicaSet"}
	gkStatefulSet = schema.GroupKind{Group: "apps", Kind: "StatefulSet"}
	gkDaemonSet   = schema.GroupKind{Group: "apps", Kind: "DaemonSet"}
	gkJob         = schema.GroupKind{Group: "batch", Kind: "Job"}
	gkCronJob     = schema.GroupKind{Group: "batch", Kind: "CronJob"}
)

func isWorkload(gk schema.GroupKind) bool {
	switch gk {
	case gkDeployment, gkReplicaSet, gkStatefulSet, gkDaemonSet, gkJob, gkCronJob:
		return true
	}
	return false
}

// RelationNames returns every Relation name the engine knows, sorted. Layout validation
// (internal/config) checks relation Pane Views against it.
func RelationNames() []string {
	out := make([]string, 0, len(relationMeta))
	for name := range relationMeta {
		out = append(out, name)
	}
	slices.Sort(out)
	return out
}

// relationNames lists the Relations of a kind, most specific first.
func relationNames(gk schema.GroupKind) []string {
	var specific []string
	switch {
	case isWorkload(gk):
		specific = []string{relPods, relConfigMaps, relSecrets, relPVCs}
	case gk == gkPod:
		specific = []string{relNode, relServices, relConfigMaps, relSecrets, relPVCs}
	case gk == gkService, gk == gkNode, gk == gkConfigMap, gk == gkSecret:
		specific = []string{relPods}
	case gk == gkPVC:
		specific = []string{relPods, relPV}
	}
	for _, lr := range linkRelations[gk] {
		specific = append(specific, lr.name)
	}
	return append(specific, relOwner, relOwned, relEvents)
}

func relationApplies(gk schema.GroupKind, rel string) bool {
	for _, r := range relationNames(gk) {
		if r == rel {
			return true
		}
	}
	return false
}

func relationInfos(gk schema.GroupKind) []*ketuiv1.RelationInfo {
	names := relationNames(gk)
	out := make([]*ketuiv1.RelationInfo, 0, len(names))
	for _, n := range names {
		md := relationMeta[n]
		info := &ketuiv1.RelationInfo{Name: n, Title: md.title, Columns: md.columns}
		if md.target != nil {
			info.Target = &ketuiv1.KindRef{Group: md.target.Group, Version: md.target.Version, Kind: md.target.Kind}
		}
		out = append(out, info)
	}
	return out
}

// node is one object of the cache with its kind and Summary.
type node struct {
	ci  *cachedInformer
	obj any
	sum *ketuiv1.Summary
	// fields are what the Relation says about it (relationMeta.columns).
	fields map[string]string
}

// summary is its Summary as a member of the Relation. The cached one is shared: it isn't changed.
func (n node) summary() *ketuiv1.Summary {
	if len(n.fields) == 0 {
		return n.sum
	}
	s := proto.Clone(n.sum).(*ketuiv1.Summary)
	if s.Fields == nil {
		s.Fields = map[string]string{}
	}
	maps.Copy(s.Fields, n.fields)
	return s
}

func (n node) uid() types.UID { return types.UID(n.sum.GetRef().GetUid()) }

func (n node) unstructured() *unstructured.Unstructured {
	u, _ := n.obj.(*unstructured.Unstructured)
	return u
}

// relResult is the evaluation of one Relation from one object.
type relResult struct {
	members []node
	needs   []informerKey // informers the result depends on (to lease and wait for)
	// soft are best-effort informers (`owned` candidates, link Relations): leased like needs, but
	// their errors never become the stream's status, and one that failed counts as synced.
	soft []informerKey
	// notices tell the user what the result may lack.
	notices []string
}

func (r *relResult) need(keys ...informerKey) { r.needs = append(r.needs, keys...) }

func (r *relResult) add(ci *cachedInformer, obj any) {
	if obj == nil {
		return
	}
	if s := ci.summaryOf(obj); s != nil {
		r.members = append(r.members, node{ci: ci, obj: obj, sum: s})
	}
}

// findObject finds an object of a kind in the cache by namespace/name (and uid if given).
func (cs *ctxState) findObject(gvr schema.GroupVersionResource, ns, name, uid string) (node, bool) {
	for _, ci := range cs.informersFor(gvr) {
		if ci.key.ns != "" && ci.key.ns != ns {
			continue
		}
		obj := ci.get(ns, name)
		if obj == nil {
			continue
		}
		if uid != "" {
			if acc, err := meta.Accessor(obj); err != nil || string(acc.GetUID()) != uid {
				continue
			}
		}
		if s := ci.summaryOf(obj); s != nil {
			return node{ci: ci, obj: obj, sum: s}, true
		}
	}
	return node{}, false
}

// podTemplateSpec returns the pod spec of a Pod or the pod template spec of a workload.
func podTemplateSpec(gk schema.GroupKind, u *unstructured.Unstructured) map[string]any {
	if u == nil {
		return nil
	}
	var path []string
	switch {
	case gk == gkPod:
		path = []string{"spec"}
	case gk == gkCronJob:
		path = []string{"spec", "jobTemplate", "spec", "template", "spec"}
	case isWorkload(gk):
		path = []string{"spec", "template", "spec"}
	default:
		return nil
	}
	m, _, _ := unstructured.NestedMap(u.Object, path...)
	return m
}

// evalRelation computes the members of a Relation from an object, using the running informers.
func (cs *ctxState) evalRelation(ctx context.Context, from node, rel string) relResult {
	var r relResult
	gk := from.ci.ki.gvk.GroupKind()
	acc, err := meta.Accessor(from.obj)
	if err != nil {
		return r
	}
	ns, uid := acc.GetNamespace(), string(acc.GetUID())
	u := from.unstructured()

	if lr, ok := linkRelationOf(gk, rel); ok {
		cs.evalLinks(ctx, &r, from, lr)
		r.members = dedupeNodes(r.members)
		return r
	}

	switch rel {
	case relOwner:
		for _, o := range acc.GetOwnerReferences() {
			gv := gvFromAPIVersion(o.APIVersion)
			ki := cs.kindByGVK(ctx, gv.WithKind(o.Kind))
			if ki == nil {
				continue
			}
			ons := ns
			if !ki.kind.GetNamespaced() {
				ons = ""
			}
			if n, ok := cs.findObject(ki.gvr, ons, o.Name, string(o.UID)); ok {
				r.need(informerKey{gvr: ki.gvr})
				r.members = append(r.members, n)
				continue
			}
			if cs.listDenied(ki.gvr) {
				// The owner's kind cannot be listed: one cached GET instead of an informer.
				if n, ok := cs.getOwner(ctx, ki, ons, o.Name, string(o.UID)); ok {
					r.members = append(r.members, n)
				}
				continue
			}
			r.need(informerKey{gvr: ki.gvr}) // a lazy full informer of the owner's kind
		}

	case relOwned:
		cs.evalOwned(ctx, &r, from, uid)

	case relEvents:
		evNS := ns
		if evNS == "" {
			evNS = "default" // events of cluster-scoped objects live in "default"
		}
		keys := cs.eventKeys([]string{evNS})
		r.need(keys...)
		seen := map[types.UID]bool{}
		for _, ci := range cs.informersFor(gvrEvents) {
			if ci.key.ns != "" && ci.key.ns != evNS {
				continue
			}
			objs := ci.byIndex(idxInvolvedUID, uid)
			objs = append(objs, ci.byIndex(idxInvolvedUID, involvedNameKey(gk.Kind, ns, acc.GetName()))...)
			for _, obj := range objs {
				if a, err := meta.Accessor(obj); err == nil && !seen[a.GetUID()] {
					seen[a.GetUID()] = true
					r.add(ci, obj)
				}
			}
		}

	case relPods:
		r.need(informerKey{gvr: gvrPods})
		pods := cs.informersFor(gvrPods)
		switch {
		case isWorkload(gk):
			r.need(informerKey{gvr: gvrReplicaSets}, informerKey{gvr: gvrJobs})
			intermediates := append(cs.informersFor(gvrReplicaSets), cs.informersFor(gvrJobs)...)
			frontier := []string{uid}
			for depth := 0; depth < 3 && len(frontier) > 0; depth++ {
				var next []string
				for _, f := range frontier {
					for _, ci := range pods {
						for _, obj := range ci.byIndex(idxOwnerUID, f) {
							r.add(ci, obj)
						}
					}
					for _, ci := range intermediates {
						for _, obj := range ci.byIndex(idxOwnerUID, f) {
							if a, err := meta.Accessor(obj); err == nil {
								next = append(next, string(a.GetUID()))
							}
						}
					}
				}
				frontier = next
			}
		case gk == gkService:
			if u == nil {
				break
			}
			sel, _, _ := unstructured.NestedStringMap(u.Object, "spec", "selector")
			if len(sel) == 0 {
				break
			}
			s := labels.SelectorFromSet(sel)
			for _, ci := range pods {
				for _, obj := range ci.byIndex("namespace", ns) {
					if a, err := meta.Accessor(obj); err == nil && s.Matches(labels.Set(a.GetLabels())) {
						r.add(ci, obj)
					}
				}
			}
		case gk == gkNode:
			for _, ci := range pods {
				for _, obj := range ci.byIndex(idxNodeName, acc.GetName()) {
					r.add(ci, obj)
				}
			}
		case gk == gkConfigMap, gk == gkSecret, gk == gkPVC:
			key := volumeKey(gk.Kind, ns, acc.GetName())
			for _, ci := range pods {
				for _, obj := range ci.byIndex(idxVolume, key) {
					r.add(ci, obj)
				}
			}
		}

	case relNode:
		r.need(informerKey{gvr: gvrNodes})
		if name := nestedString(u, "spec", "nodeName"); name != "" {
			if n, ok := cs.findObject(gvrNodes, "", name, ""); ok {
				r.members = append(r.members, n)
			}
		}

	case relServices:
		r.need(informerKey{gvr: gvrServices})
		podLabels := labels.Set(acc.GetLabels())
		for _, ci := range cs.informersFor(gvrServices) {
			for _, obj := range ci.byIndex("namespace", ns) {
				su, ok := obj.(*unstructured.Unstructured)
				if !ok {
					continue
				}
				sel, _, _ := unstructured.NestedStringMap(su.Object, "spec", "selector")
				if len(sel) > 0 && labels.SelectorFromSet(sel).Matches(podLabels) {
					r.add(ci, obj)
				}
			}
		}

	case relConfigMaps, relSecrets, relPVCs:
		kind, gvr := "ConfigMap", gvrConfigMaps
		switch rel {
		case relSecrets:
			kind, gvr = "Secret", gvrSecrets
		case relPVCs:
			kind, gvr = "PersistentVolumeClaim", gvrPVCs
		}
		r.need(informerKey{gvr: gvr})
		for _, v := range volumeRefsFromSpec(podTemplateSpec(gk, u)) {
			if v.kind != kind {
				continue
			}
			if n, ok := cs.findObject(gvr, ns, v.name, ""); ok {
				r.members = append(r.members, n)
			}
		}

	case relPV:
		r.need(informerKey{gvr: gvrPVs})
		if name := nestedString(u, "spec", "volumeName"); name != "" {
			if n, ok := cs.findObject(gvrPVs, "", name, ""); ok {
				r.members = append(r.members, n)
			}
		}
	}
	r.members = dedupeNodes(r.members)
	return r
}

func dedupeNodes(ns []node) []node {
	seen := make(map[types.UID]bool, len(ns))
	out := ns[:0]
	for _, n := range ns {
		if seen[n.uid()] {
			continue
		}
		seen[n.uid()] = true
		out = append(out, n)
	}
	return out
}

func nestedString(u *unstructured.Unstructured, path ...string) string {
	if u == nil {
		return ""
	}
	v, _, _ := unstructured.NestedString(u.Object, path...)
	return v
}
