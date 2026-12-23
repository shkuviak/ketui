package kube

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/tools/cache"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Link Relations: objects linked by names in specs, and the policies attached to them. This file
// evaluates them for any kind; links_table.go says which kinds have which.
//
// What they read is best-effort (relResult.soft): a kind the cluster doesn't have is skipped, and one
// that can't be read is reported in relResult.notices, so that an empty result is never misleading.

// fieldVia is the Summary field that says why an object is a member of a Relation.
const fieldVia = "via"

// objectRef is an object named by another one.
type objectRef struct {
	gk       schema.GroupKind
	ns, name string
	section  string // the part of it that is named (a listener, a port); "" = all of it
	// inherited: reached through another ref, so that none of its own sections is concerned.
	inherited bool
	optional  bool // it may not exist
}

// key identifies the object, whatever the section.
func (r objectRef) key() objectRef { return objectRef{gk: r.gk, ns: r.ns, name: r.name} }

// label is the object as shown: "gateway/public".
func (r objectRef) label() string { return strings.ToLower(r.gk.Kind) + "/" + r.name }

// appendRef adds the object that a reference names. What it leaves out is the kind def, in ns.
func appendRef(refs []objectRef, m map[string]any, def schema.GroupKind, ns string) []objectRef {
	r := objectRef{gk: def, ns: ns}
	r.name, _ = m["name"].(string)
	if r.name == "" {
		return refs
	}
	if g, ok := m["group"].(string); ok { // "" is the core group
		r.gk.Group = g
	}
	if v, ok := m["apiVersion"].(string); ok { // the older APIs name a version too
		r.gk.Group = gvFromAPIVersion(v).Group
	}
	if k, _ := m["kind"].(string); k != "" {
		r.gk.Kind = k
	}
	if n, _ := m["namespace"].(string); n != "" {
		r.ns = n
	}
	r.section, _ = m["sectionName"].(string)
	return append(refs, r)
}

// mapsAt is the list of objects at a path.
func mapsAt(m map[string]any, path ...string) []map[string]any {
	v, _, _ := unstructured.NestedFieldNoCopy(m, path...)
	list, _ := v.([]any)
	out := make([]map[string]any, 0, len(list))
	for _, e := range list {
		if em, ok := e.(map[string]any); ok {
			out = append(out, em)
		}
	}
	return out
}

func linkRelationOf(gk schema.GroupKind, name string) (linkRelation, bool) {
	for _, lr := range linkRelations[gk] {
		if lr.name == name {
			return lr, true
		}
	}
	return linkRelation{}, false
}

// linkEval is the evaluation of one link Relation.
type linkEval struct {
	cs  *ctxState
	ctx context.Context
	res *relResult
}

func (cs *ctxState) evalLinks(ctx context.Context, r *relResult, from node, lr linkRelation) {
	e := &linkEval{cs: cs, ctx: ctx, res: r}
	if lr.refs != nil {
		e.refMembers(from, lr)
		return
	}
	e.policyMembers(from, lr.policies)
}

// ---------- named objects ----------

func (e *linkEval) refMembers(from node, lr linkRelation) {
	for _, l := range e.follow(from, lr) {
		switch {
		case l.found:
			e.res.members = append(e.res.members, l.node)
		case l.missing && !l.ref.optional:
			e.notice("%s not found%s", l.ref.label(), inNamespace(l.ref.ns))
		}
	}
}

// linkedObject is a named object, as far as it is known.
type linkedObject struct {
	ref     objectRef
	node    node
	found   bool
	missing bool // it doesn't exist, or its kind doesn't; neither found nor missing = not known (yet)
}

// follow finds the objects that `from` names. One that has the same Relation is followed too: a route
// attached to a ListenerSet is served by its Gateway.
func (e *linkEval) follow(from node, lr linkRelation) []linkedObject {
	var out []linkedObject
	seen := map[objectRef]bool{}
	var walk func(n node, lr linkRelation, inherited bool)
	walk = func(n node, lr linkRelation, inherited bool) {
		u := n.unstructured()
		if u == nil {
			return
		}
		for _, ref := range lr.refs(u) {
			ref.inherited = inherited
			if seen[ref] {
				continue
			}
			seen[ref] = true
			l := e.find(ref)
			out = append(out, l)
			if next, ok := linkRelationOf(ref.gk, lr.name); ok && l.found && next.refs != nil {
				walk(l.node, next, true)
			}
		}
	}
	walk(from, lr, false)
	return out
}

func (e *linkEval) find(ref objectRef) linkedObject {
	l := linkedObject{ref: ref}
	ci, served := e.informer(ref.gk, ref.ns)
	if ci == nil {
		l.missing = !served
		return l
	}
	ns := ref.ns
	if !ci.ki.kind.GetNamespaced() {
		ns = ""
	}
	if obj := ci.get(ns, ref.name); obj != nil {
		if s := ci.summaryOf(obj); s != nil {
			l.node, l.found = node{ci: ci, obj: obj, sum: s}, true
		}
		return l
	}
	l.missing = ci.isSynced()
	return l
}

// informer asks for the objects of a kind in a namespace. It returns their informer once it runs;
// served = the cluster may have the kind.
func (e *linkEval) informer(gk schema.GroupKind, ns string) (ci *cachedInformer, served bool) {
	ki, err := e.cs.servedKind(gk)
	if err != nil {
		e.notice("Can't tell whether the cluster has %s: %v", gk.Kind, err)
		return nil, true
	}
	if ki == nil {
		return nil, false
	}
	key := e.cs.linkKey(ki, ns)
	e.res.soft = append(e.res.soft, key)
	if ci = e.cs.runningInformer(key); ci == nil {
		return nil, true
	}
	switch st := ci.getStatus(); {
	case st.GetCode() == ketuiv1.StreamStatus_CODE_FORBIDDEN:
		e.notice("No permission to list %s%s", gk.Kind, inNamespace(ns))
	case st != nil && !ci.isSynced():
		e.notice("Can't list %s%s: %s", gk.Kind, inNamespace(ns), st.GetMessage())
	}
	return ci, true
}

// notice tells the user, once, about something the result may lack.
func (e *linkEval) notice(format string, args ...any) {
	if n := fmt.Sprintf(format, args...); !slices.Contains(e.res.notices, n) {
		e.res.notices = append(e.res.notices, n)
	}
}

func inNamespace(ns string) string {
	if ns == "" {
		return ""
	}
	return " in " + ns
}

// linkKey is the informer that holds the objects of a kind in a namespace: that namespace's own, unless
// one already has them all.
func (cs *ctxState) linkKey(ki *kindInfo, ns string) informerKey {
	all := informerKey{gvr: ki.gvr}
	if ns == "" || !ki.kind.GetNamespaced() || coreGVRs[ki.gvr] {
		return all
	}
	if ci := cs.runningInformer(all); ci != nil && ci.isSynced() && ci.getStatus() == nil {
		return all
	}
	return informerKey{gvr: ki.gvr, ns: ns}
}

// servedKind finds a kind by group and kind, in the version the cluster prefers (nil = it has none).
// Unlike find, it doesn't run discovery again for a kind that is absent.
func (cs *ctxState) servedKind(gk schema.GroupKind) (*kindInfo, error) {
	ref := &ketuiv1.KindRef{Group: gk.Group, Kind: gk.Kind}
	if ki := findKind(builtinKinds(), ref); ki != nil && cs.serves(ki) {
		return ki, nil
	}
	if cs.cachedKinds() == nil {
		cl, err := cs.clients()
		if err != nil {
			return nil, err
		}
		if ki := cs.lookupKind(cl, ref); ki != nil {
			return ki, nil
		}
	}
	kinds, err := cs.kindsOf(false)
	if err != nil {
		return nil, err
	}
	return findKindAnyVersion(kinds, ref), nil
}

// ---------- attached policies ----------

func (e *linkEval) policyMembers(from node, sources []policySource) {
	pos := map[types.UID]int{}
	for _, src := range sources {
		for _, t := range e.targets(from, src.of) {
			for _, gk := range src.kinds {
				ci, _ := e.informer(gk, t.ref.ns)
				if ci == nil {
					continue
				}
				for _, obj := range ci.byIndex(cache.NamespaceIndex, t.ref.ns) {
					u, ok := obj.(*unstructured.Unstructured)
					if !ok {
						continue
					}
					sections, ok := t.attached(u)
					if !ok {
						continue
					}
					via := t.via(sections)
					if i, ok := pos[u.GetUID()]; ok { // one policy, several targets
						e.res.members[i].fields[fieldVia] += ", " + via
						continue
					}
					if s := ci.summaryOf(obj); s != nil {
						pos[u.GetUID()] = len(e.res.members)
						e.res.members = append(e.res.members, node{ci: ci, obj: obj, sum: s, fields: map[string]string{fieldVia: via}})
					}
				}
			}
		}
	}
}

// targets are the objects whose policies affect `from`: itself, or those of one of its Relations.
func (e *linkEval) targets(from node, of string) []*policyTarget {
	gk := from.ci.ki.gvk.GroupKind()
	if of == "" {
		ref := from.sum.GetRef()
		t := &policyTarget{ref: objectRef{gk: gk, ns: ref.GetNamespace(), name: ref.GetName()}, self: true, whole: true}
		t.know(from)
		return []*policyTarget{t}
	}
	lr, ok := linkRelationOf(gk, of)
	if !ok || lr.refs == nil {
		return nil
	}
	var out []*policyTarget
	byKey := map[objectRef]*policyTarget{}
	for _, l := range e.follow(from, lr) {
		t := byKey[l.ref.key()]
		if t == nil {
			t = &policyTarget{ref: l.ref.key()}
			byKey[l.ref.key()] = t
			out = append(out, t)
		}
		t.addRef(l.ref)
		if l.found {
			t.know(l.node)
		}
	}
	return out
}

// know keeps the labels of a target that was found, for the policies that select it by label.
func (t *policyTarget) know(n node) {
	if acc, err := meta.Accessor(n.obj); err == nil {
		t.found, t.labels = true, labels.Set(acc.GetLabels())
	}
}
