package kube

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/diag"
)

// discoveryTTL is how long discovery results (and the CRD columns derived from them) are cached.
const discoveryTTL = 10 * time.Minute

// kindInfo is everything the engine knows about one kind of one Context.
type kindInfo struct {
	gvr     schema.GroupVersionResource
	gvk     schema.GroupVersionKind
	kind    *ketuiv1.Kind   // immutable once built; read it with its columns through message
	printer *printerColumns // custom kinds only (nil for the others)
}

// message is the kind as Frontends see it: with the printer columns read so far.
func (k *kindInfo) message() *ketuiv1.Kind {
	_, columns, _ := k.printer.get()
	if columns == nil {
		return k.kind
	}
	out := cloneKind(k.kind)
	out.Columns = columns
	return out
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
	standard("autoscaling", "v2", "horizontalpodautoscalers", "HorizontalPodAutoscaler", true, "hpa"),
	standard("networking.k8s.io", "v1", "networkpolicies", "NetworkPolicy", true, "netpol"),
	standard("networking.k8s.io", "v1", "ingressclasses", "IngressClass", false),
	standard("policy", "v1", "poddisruptionbudgets", "PodDisruptionBudget", true, "pdb"),
	standard("", "v1", "serviceaccounts", "ServiceAccount", true, "sa"),
	standard("", "v1", "resourcequotas", "ResourceQuota", true, "quota"),
	standard("", "v1", "limitranges", "LimitRange", true, "limits"),
	standard("discovery.k8s.io", "v1", "endpointslices", "EndpointSlice", true),
	standard("rbac.authorization.k8s.io", "v1", "roles", "Role", true),
	standard("rbac.authorization.k8s.io", "v1", "rolebindings", "RoleBinding", true),
	standard("rbac.authorization.k8s.io", "v1", "clusterroles", "ClusterRole", false),
	standard("rbac.authorization.k8s.io", "v1", "clusterrolebindings", "ClusterRoleBinding", false),
	standard("storage.k8s.io", "v1", "storageclasses", "StorageClass", false, "sc"),
}

// standard is a kind every supported cluster serves (Kubernetes 1.23 and later), so opening it needs
// no lookup. It is lazy.
func standard(group, version, resource, kind string, namespaced bool, short ...string) builtin {
	return builtin{schema.GroupVersionResource{Group: group, Version: version, Resource: resource}, kind, namespaced, short, false}
}

// metadataOnly are the kinds only ever listed and watched as metadata, never their content: Secrets
// so that it is never read, ConfigMaps because it can be large and no view of a list needs it.
var metadataOnly = map[schema.GroupVersionResource]bool{gvrSecrets: true, gvrConfigMaps: true}

// coreGVRs are the kinds watched while a Context is warm.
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
			Columns:      columnsFor(gvk.GroupKind()),
			Capabilities: capabilitiesOf(gvk.GroupKind(), builtinSubresources[gvk.GroupKind()]),
		},
	}
}

// builtinKinds are the kinds of builtins, built once.
var builtinKinds = sync.OnceValue(func() []*kindInfo {
	out := make([]*kindInfo, len(builtins))
	for i, b := range builtins {
		out[i] = builtinKindInfo(b)
	}
	return out
})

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

func columnsFor(gk schema.GroupKind) []*ketuiv1.Column {
	if c, ok := typedColumns[gk]; ok {
		return c
	}
	return []*ketuiv1.Column{ageCol()}
}

// kindCache holds one Context's discovery results.
type kindCache struct {
	// fetching is held during discovery, so one runs at a time. Reading the last results only
	// takes mu: it never waits for the network.
	fetching sync.Mutex

	mu      sync.Mutex
	fetched time.Time
	kinds   []*kindInfo
	single  []*kindInfo // looked up one by one (lookupKind) before discovery answered
}

func (kc *kindCache) lookedUp() []*kindInfo {
	kc.mu.Lock()
	defer kc.mu.Unlock()
	return kc.single
}

// keep remembers a kind that was looked up. It returns the one to use: the first kept wins, so that
// its columns are read once.
func (kc *kindCache) keep(ki *kindInfo) *kindInfo {
	kc.mu.Lock()
	defer kc.mu.Unlock()
	if known := byGVR(append(slices.Clone(kc.kinds), kc.single...), ki.gvr); known != nil {
		return known
	}
	kc.single = append(slices.Clone(kc.single), ki)
	return ki
}

func byGVR(kinds []*kindInfo, gvr schema.GroupVersionResource) *kindInfo {
	for _, ki := range kinds {
		if ki.gvr == gvr {
			return ki
		}
	}
	return nil
}

func (kc *kindCache) last() (kinds []*kindInfo, fetched time.Time) {
	kc.mu.Lock()
	defer kc.mu.Unlock()
	return kc.kinds, kc.fetched
}

// store keeps the results of discovery. Columns read before stay with their kind.
func (kc *kindCache) store(kinds []*kindInfo, fetched time.Time) {
	kc.mu.Lock()
	defer kc.mu.Unlock()
	read := map[schema.GroupVersionResource]*printerColumns{}
	for _, ki := range append(slices.Clone(kc.kinds), kc.single...) {
		read[ki.gvr] = ki.printer
	}
	for _, ki := range kinds {
		if p := read[ki.gvr]; p != nil {
			ki.printer = p
		}
	}
	kc.kinds, kc.fetched = kinds, fetched
}

// discoverKinds lists every kind of the cluster. It waits for all of its API groups.
func discoverKinds(cl *ctxClients) ([]*kindInfo, error) {
	lists, err := discovery.ServerPreferredResources(cl.pub.Discovery)
	if len(lists) == 0 && err != nil {
		return nil, err
	}
	// ServerPreferredResources drops subresources, so they come from the full listing, which the
	// memory-cached discovery client has already fetched. Failed groups are skipped.
	_, all, _ := cl.pub.Discovery.ServerGroupsAndResources()
	return kindsIn(lists, subresourcesOf(all)), nil
}

// kindsIn are the kinds of some API resource lists, by group and kind.
func kindsIn(lists []*metav1.APIResourceList, subresources map[schema.GroupResource]map[string]bool) []*kindInfo {
	var out []*kindInfo
	for _, l := range lists {
		if l == nil {
			continue
		}
		gv, err := schema.ParseGroupVersion(l.GroupVersion)
		if err != nil {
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
			ki := &kindInfo{gvr: gvr, gvk: gvk, kind: &ketuiv1.Kind{
				Group: g, Version: v, Kind: r.Kind, Resource: r.Name, Namespaced: r.Namespaced,
				ShortNames: r.ShortNames, Verbs: []string(r.Verbs), Core: coreGVRs[gvr],
				Columns:      columnsFor(gvk.GroupKind()),
				Capabilities: capabilitiesOf(gvk.GroupKind(), subresources[gvr.GroupResource()]),
			}}
			if mayHaveCRD(ki) {
				ki.printer = &printerColumns{}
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
	return out
}

// subresourcesOf maps each resource to its subresources ("deployments" → {"scale", "status"}).
func subresourcesOf(lists []*metav1.APIResourceList) map[schema.GroupResource]map[string]bool {
	out := map[schema.GroupResource]map[string]bool{}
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

// kindsOf returns the Context's kinds. Results older than the TTL are still returned, and refreshed
// in the background; force waits for a new discovery.
func (cs *ctxState) kindsOf(force bool) ([]*kindInfo, error) {
	if last, fetched := cs.kinds.last(); last != nil && !force {
		if cs.m.clock.Now().Sub(fetched) >= discoveryTTL {
			go func() { _, _ = cs.discover(false) }()
		}
		return last, nil
	}
	return cs.discover(force)
}

// discover runs discovery unless another run has just refreshed the kinds.
func (cs *ctxState) discover(force bool) ([]*kindInfo, error) {
	kc := &cs.kinds
	kc.fetching.Lock()
	defer kc.fetching.Unlock()
	start := cs.m.clock.Now()
	last, fetched := kc.last()
	if !force && last != nil && start.Sub(fetched) < discoveryTTL {
		return last, nil
	}
	cl, err := cs.clients()
	if err != nil {
		return nil, err
	}
	if last != nil || force {
		cl.pub.Discovery.Invalidate()
	}
	task := cs.m.opts.Tasks.Begin(diag.Discovery, cs.name, "Fetch the kinds (CRDs included)", "")
	kinds, err := discoverKinds(cl)
	task.End(err)
	if err != nil {
		if last != nil {
			return last, nil // keep stale results over none
		}
		return nil, err
	}
	kc.store(kinds, start)
	cs.m.log.Info("kinds discovered", "context", cs.name, "kinds", len(kinds), "took", cs.m.clock.Now().Sub(start))
	return kinds, nil
}

// cachedKinds returns discovery results if they were already fetched. It never waits for the
// network, not even for a discovery in progress.
func (cs *ctxState) cachedKinds() []*kindInfo {
	kinds, _ := cs.kinds.last()
	return kinds
}

func refOf(gvk schema.GroupVersionKind) *ketuiv1.KindRef {
	return &ketuiv1.KindRef{Group: gvk.Group, Version: gvk.Version, Kind: gvk.Kind}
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

// findKind finds a kind as asked, version included if there is one (nil = none).
func findKind(kinds []*kindInfo, k *ketuiv1.KindRef) *kindInfo {
	for _, ki := range kinds {
		if matchKind(ki, k) {
			return ki
		}
	}
	return nil
}

// findKindAnyVersion is findKind, but honours a version that is not the preferred one by
// re-targeting the preferred kind's resource to that version.
func findKindAnyVersion(kinds []*kindInfo, k *ketuiv1.KindRef) *kindInfo {
	if ki := findKind(kinds, k); ki != nil || k.GetVersion() == "" {
		return ki
	}
	if ki := findKind(kinds, &ketuiv1.KindRef{Group: k.GetGroup(), Kind: k.GetKind()}); ki != nil {
		return withVersion(ki, k.GetVersion())
	}
	return nil
}

// resolve finds a kind by KindRef, with its columns. Built-in kinds resolve at once.
func (cs *ctxState) resolve(ctx context.Context, k *ketuiv1.KindRef) (*kindInfo, error) {
	ki, err := cs.find(k, searchAgain)
	if err != nil {
		return nil, err
	}
	if cl, err := cs.clients(); err == nil {
		cs.readColumns(ctx, cl, ki)
	}
	return ki, nil
}

// effort is how far to go to find a kind that isn't known yet.
type effort int

const (
	knownOnly   effort = iota // never waits for the cluster
	askOnce                   // asks the cluster, unless it already said which kinds it has: for a kind that may well be absent
	searchAgain               // also asks for the kinds added since: for a kind that the user names
)

// find finds a kind by what is known of it: a name (or a short one) and a group, and a version if it
// matters. A version that isn't the preferred one is honoured. Its printer columns may not be read yet
// (see resolve). It is the only way from a name to a kind; kindByGVR is the one from a resource.
func (cs *ctxState) find(k *ketuiv1.KindRef, how effort) (*kindInfo, error) {
	if k == nil || k.GetKind() == "" {
		return nil, fmt.Errorf("%w: empty kind", ErrInvalidRequest)
	}
	if ki := findKind(builtinKinds(), k); ki != nil && cs.serves(ki) {
		return ki, nil
	}
	ki, err := cs.findCustom(k, how)
	if ki != nil {
		return ki, nil
	}
	// Discovery failed (cluster unreachable?): another version of a built-in kind still resolves.
	if how == searchAgain {
		if ki := findKindAnyVersion(builtinKinds(), k); ki != nil {
			return ki, nil
		}
	}
	if err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("%w: %s", ErrKindNotFound, kindString(k))
}

// findCustom finds a kind that isn't built in: in the last discovery, else by asking for it alone, else
// in a new discovery. nil without an error: the cluster doesn't have it, as far as asked.
func (cs *ctxState) findCustom(k *ketuiv1.KindRef, how effort) (*kindInfo, error) {
	if how == knownOnly {
		return findKindAnyVersion(slices.Concat(cs.cachedKinds(), cs.kinds.lookedUp()), k), nil
	}
	cl, err := cs.clients()
	if err != nil {
		return nil, err
	}
	discovered := cs.cachedKinds() != nil
	if discovered {
		kinds, _ := cs.kindsOf(false) // refreshes them when they are old
		if ki := findKindAnyVersion(kinds, k); ki != nil || how == askOnce {
			return ki, nil
		}
	}
	if ki := cs.lookupKind(cl, k); ki != nil {
		return ki, nil
	}
	kinds, err := cs.kindsOf(discovered)
	if err != nil {
		return nil, err
	}
	return findKindAnyVersion(kinds, k), nil
}

// serves reports whether the cluster has a built-in kind in that version. It is assumed to, until
// discovery says that it only has another one (an old cluster).
func (cs *ctxState) serves(ki *kindInfo) bool {
	kinds := cs.cachedKinds()
	return byGVR(kinds, ki.gvr) != nil || findKind(kinds, &ketuiv1.KindRef{Group: ki.gvk.Group, Kind: ki.gvk.Kind}) == nil
}

func withVersion(ki *kindInfo, version string) *kindInfo {
	cp := *ki
	cp.gvr.Version = version
	cp.gvk.Version = version
	cp.kind = cloneKind(ki.kind)
	cp.kind.Version = version
	if ki.printer != nil {
		cp.printer = &printerColumns{} // each version has its own
	}
	return &cp
}

func cloneKind(k *ketuiv1.Kind) *ketuiv1.Kind {
	return &ketuiv1.Kind{
		Group: k.Group, Version: k.Version, Kind: k.Kind, Resource: k.Resource, Namespaced: k.Namespaced,
		ShortNames: k.ShortNames, Verbs: k.Verbs, Core: k.Core, Columns: k.Columns,
		Capabilities: k.Capabilities,
	}
}

// kindByGVR finds a kind by resource, preferring discovery (printer columns) over builtins.
func (cs *ctxState) kindByGVR(gvr schema.GroupVersionResource) *kindInfo {
	if ki := byGVR(cs.cachedKinds(), gvr); ki != nil {
		return ki
	}
	if ki := byGVR(cs.kinds.lookedUp(), gvr); ki != nil {
		return ki
	}
	return builtinByGVR(gvr)
}

func kindString(k *ketuiv1.KindRef) string {
	if k.GetGroup() == "" {
		return k.GetKind()
	}
	return k.GetKind() + "." + k.GetGroup()
}
