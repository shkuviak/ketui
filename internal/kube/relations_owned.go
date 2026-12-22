package kube

import (
	"context"
	"maps"
	"sort"
	"strings"
	"sync"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// `owned` and `owner` beyond the running informers (technical-specs §6.4).
//
// An `owned` evaluation also looks in kinds nobody watches yet: it returns candidate kinds as
// soft needs, and the caller leases a metadata-only informer (informerKey.meta) for each. They
// go through the usual lazy-kind machinery (LazyKindDelay, LazyKindIdle, shared, rate-limited).
// Candidates are:
//   - kinds learned from ownerReferences seen by any running informer (owner Kind → dependent GVR);
//   - for an object of a custom group (has a dot, not *.k8s.io), every listable kind of that group.
//
// Namespaced owners only get namespaced candidates. Kinds whose list is denied are skipped for
// listDeniedRetry.

const (
	// maxOwnedCandidates caps the metadata informers one `owned` evaluation may ask for.
	maxOwnedCandidates = 20
	// listDeniedRetry is how long a kind whose list was forbidden (or not found) is skipped.
	listDeniedRetry = 10 * time.Minute
	// ownerGetTTL is how long a single-GET owner lookup (list denied) is cached.
	ownerGetTTL = time.Minute
	// ownerGetTimeout bounds one owner GET.
	ownerGetTimeout = 5 * time.Second
)

type ownerGetKey struct {
	gvr      schema.GroupVersionResource
	ns, name string
}

type ownerGetEntry struct {
	at  time.Time
	obj *unstructured.Unstructured // nil = not found / denied
}

// ownedState is one Context's memory for `owned`/`owner` lookups. Zero value is ready to use.
type ownedState struct {
	mu      sync.Mutex
	learned map[schema.GroupKind]map[schema.GroupVersionResource]struct{}
	denied  map[schema.GroupVersionResource]time.Time // until
	gets    map[ownerGetKey]ownerGetEntry
}

// learnOwnerKinds records that objects of gvr are owned by the kinds of refs.
func (cs *ctxState) learnOwnerKinds(gvr schema.GroupVersionResource, refs []metav1.OwnerReference) {
	if len(refs) == 0 {
		return
	}
	st := &cs.owned
	st.mu.Lock()
	defer st.mu.Unlock()
	for _, r := range refs {
		gk := schema.GroupKind{Group: gvFromAPIVersion(r.APIVersion).Group, Kind: r.Kind}
		set := st.learned[gk]
		if _, ok := set[gvr]; ok {
			continue
		}
		if st.learned == nil {
			st.learned = map[schema.GroupKind]map[schema.GroupVersionResource]struct{}{}
		}
		if set == nil {
			set = map[schema.GroupVersionResource]struct{}{}
			st.learned[gk] = set
		}
		set[gvr] = struct{}{}
	}
}

// learnedOwnedKinds returns the dependent kinds seen owned by gk, sorted.
func (cs *ctxState) learnedOwnedKinds(gk schema.GroupKind) []schema.GroupVersionResource {
	st := &cs.owned
	st.mu.Lock()
	defer st.mu.Unlock()
	out := make([]schema.GroupVersionResource, 0, len(st.learned[gk]))
	for gvr := range st.learned[gk] {
		out = append(out, gvr)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].String() < out[j].String() })
	return out
}

func (cs *ctxState) markListDenied(gvr schema.GroupVersionResource) {
	st := &cs.owned
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.denied == nil {
		st.denied = map[schema.GroupVersionResource]time.Time{}
	}
	st.denied[gvr] = cs.m.clock.Now().Add(listDeniedRetry)
}

func (cs *ctxState) listDenied(gvr schema.GroupVersionResource) bool {
	st := &cs.owned
	st.mu.Lock()
	defer st.mu.Unlock()
	until, ok := st.denied[gvr]
	if !ok {
		return false
	}
	if cs.m.clock.Now().Before(until) {
		return true
	}
	delete(st.denied, gvr) // retry
	return false
}

// customGroup reports whether a group is a custom (CRD or aggregated) API group whose kinds an
// operator is likely to own: it has a dot and is not one of Kubernetes' own *.k8s.io groups.
func customGroup(g string) bool {
	return strings.Contains(g, ".") && !strings.HasSuffix(g, ".k8s.io")
}

// ownedCandidates returns the metadata informer keys an `owned` evaluation from `from` should
// lease, best first, at most maxOwnedCandidates. Kinds with a full informer are left out (they are
// searched directly), as are core kinds, events, unwatchable, cluster-scoped (for a namespaced
// owner) and recently denied kinds.
func (cs *ctxState) ownedCandidates(ctx context.Context, from node) []informerKey {
	cl, err := cs.clients()
	if err != nil || cl.meta == nil {
		return nil
	}
	gk := from.ci.ki.gvk.GroupKind()
	namespaced := from.ci.ki.kind.GetNamespaced()

	kinds := cs.cachedKinds()
	if kinds == nil {
		kinds, _ = cs.kindsOf(false)
	}
	byGVR := make(map[schema.GroupVersionResource]*kindInfo, len(kinds))
	for _, ki := range kinds {
		byGVR[ki.gvr] = ki
	}

	var gvrs []schema.GroupVersionResource
	gvrs = append(gvrs, cs.learnedOwnedKinds(gk)...)
	if customGroup(gk.Group) {
		for _, ki := range kinds { // sorted by group, kind
			if ki.gvk.Group == gk.Group {
				gvrs = append(gvrs, ki.gvr)
			}
		}
	}

	cs.mu.Lock()
	full := map[schema.GroupVersionResource]bool{}
	for k, ci := range cs.informers {
		if !k.meta && !ci.stopped {
			full[k.gvr] = true
		}
	}
	cs.mu.Unlock()

	var out []informerKey
	seen := map[schema.GroupVersionResource]bool{}
	for _, gvr := range gvrs {
		if len(out) >= maxOwnedCandidates {
			break
		}
		if seen[gvr] {
			continue
		}
		seen[gvr] = true
		ki := byGVR[gvr]
		switch {
		case ki == nil, coreGVRs[gvr], gvr == gvrEvents, full[gvr], !canWatch(ki),
			namespaced && !ki.kind.GetNamespaced(), cs.listDenied(gvr):
			continue
		}
		out = append(out, informerKey{gvr: gvr, meta: true})
	}
	return out
}

// coreOwnedBy are the core kinds that objects of a known kind own.
var coreOwnedBy = map[schema.GroupKind][]schema.GroupVersionResource{
	gkDeployment:  {gvrReplicaSets},
	gkReplicaSet:  {gvrPods},
	gkStatefulSet: {gvrPods, gvrPVCs},
	gkDaemonSet:   {gvrPods},
	gkCronJob:     {gvrJobs},
	gkJob:         {gvrPods},
}

// coreOwnedKeys are the core informers an `owned` evaluation reads: those of coreOwnedBy, or all of
// them for any other owner (events have no owner).
func coreOwnedKeys(owner schema.GroupKind) []informerKey {
	var keys []informerKey
	if gvrs, ok := coreOwnedBy[owner]; ok {
		for _, gvr := range gvrs {
			keys = append(keys, informerKey{gvr: gvr})
		}
		return keys
	}
	for _, b := range builtins {
		if b.core && b.namespaced && b.gvr != gvrEvents {
			keys = append(keys, informerKey{gvr: b.gvr})
		}
	}
	return keys
}

// evalOwned fills the `owned` members: every running informer (full or metadata-only) whose
// owner-uid index has the uid; a full Summary wins over a metadata one for the same object.
func (cs *ctxState) evalOwned(ctx context.Context, r *relResult, from node, uid string) {
	r.soft = append(r.soft, coreOwnedKeys(from.ci.ki.gvk.GroupKind())...)
	r.soft = append(r.soft, cs.ownedCandidates(ctx, from)...)
	pos := map[string]int{}
	for _, ci := range cs.runningInformers(true) {
		for _, obj := range ci.byIndex(idxOwnerUID, uid) {
			s := ci.summaryOf(obj)
			if s == nil {
				continue
			}
			n := node{ci: ci, obj: obj, sum: s}
			id := s.GetRef().GetUid()
			if i, ok := pos[id]; ok {
				if r.members[i].ci.key.meta && !ci.key.meta {
					r.members[i] = n
				}
				continue
			}
			pos[id] = len(r.members)
			r.members = append(r.members, n)
		}
	}
}

// getOwner fetches one owner with a single GET (cached ownerGetTTL), for kinds whose list is
// denied. The returned node has a detached informer (no index, no store).
func (cs *ctxState) getOwner(ctx context.Context, ki *kindInfo, ns, name, uid string) (node, bool) {
	key := ownerGetKey{gvr: ki.gvr, ns: ns, name: name}
	now := cs.m.clock.Now()
	st := &cs.owned
	st.mu.Lock()
	e, ok := st.gets[key]
	st.mu.Unlock()
	if !ok || now.Sub(e.at) >= ownerGetTTL {
		e = ownerGetEntry{at: now}
		if cl, err := cs.clients(); err == nil {
			gctx, cancel := context.WithTimeout(ctx, ownerGetTimeout)
			res := cl.pub.Dynamic.Resource(ki.gvr)
			var obj *unstructured.Unstructured
			if ns != "" {
				obj, err = res.Namespace(ns).Get(gctx, name, metav1.GetOptions{})
			} else {
				obj, err = res.Get(gctx, name, metav1.GetOptions{})
			}
			cancel()
			if err == nil {
				e.obj = obj
			}
		}
		st.mu.Lock()
		if st.gets == nil {
			st.gets = map[ownerGetKey]ownerGetEntry{}
		}
		for k, old := range st.gets { // keep the cache small
			if now.Sub(old.at) >= ownerGetTTL {
				delete(st.gets, k)
			}
		}
		st.gets[key] = e
		st.mu.Unlock()
	}
	if e.obj == nil || (uid != "" && string(e.obj.GetUID()) != uid) {
		return node{}, false
	}
	ci := &cachedInformer{cs: cs, key: informerKey{gvr: ki.gvr}, ki: ki}
	s, err := summarize(cs.name, ki, e.obj)
	if err != nil {
		return node{}, false
	}
	return node{ci: ci, obj: e.obj, sum: s}, true
}

// summaryContentChanged reports a visible difference between two Summaries of the same
// resourceVersion: a metadata-only Summary upgraded to a full one, or a member of a Relation that is
// now there for another reason.
func summaryContentChanged(a, b *ketuiv1.Summary) bool {
	return a.GetHealth() != b.GetHealth() || a.GetStatus() != b.GetStatus() ||
		!maps.Equal(a.GetFields(), b.GetFields()) || (a.GetDetail() == nil) != (b.GetDetail() == nil)
}
