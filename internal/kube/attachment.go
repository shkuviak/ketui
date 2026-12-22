package kube

import (
	"slices"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Policy attachment, as Gateway API defines it (GEP-713): a policy names its targets in
// `spec.targetRefs` (or the older `targetRef`), and Envoy Gateway's also select them by label
// (`targetSelectors`). Nothing here depends on the kind of the policy or of its target.

// policyTarget is an object that policies can be attached to.
type policyTarget struct {
	ref  objectRef // without a section
	self bool      // it is the object the policies are listed for
	// whole: all of its sections are concerned, else only those in sections.
	whole    bool
	sections []string

	found  bool // its labels are known
	labels labels.Set
}

// addRef adds what a reference concerns of the target.
func (t *policyTarget) addRef(r objectRef) {
	switch {
	case r.inherited: // only what applies to all of it
	case r.section == "":
		t.whole = true
	default:
		t.sections = append(t.sections, r.section)
	}
}

// attached reports whether a policy of the target's namespace is attached to it, and to which of its
// sections (none = to all of it).
func (t *policyTarget) attached(policy *unstructured.Unstructured) (sections []string, ok bool) {
	refs := mapsAt(policy.Object, "spec", "targetRefs")
	if m, found, _ := unstructured.NestedMap(policy.Object, "spec", "targetRef"); found {
		refs = append(refs, m)
	}
	for _, m := range refs {
		for _, r := range appendRef(nil, m, t.ref.gk, policy.GetNamespace()) {
			switch {
			case r.key() != t.ref:
			case r.section == "":
				return nil, true
			case t.whole || slices.Contains(t.sections, r.section):
				sections = append(sections, r.section)
			}
		}
	}
	if t.selectedBy(policy) {
		return nil, true
	}
	return sections, len(sections) > 0
}

// selectedBy reports whether a policy selects the target by its labels.
func (t *policyTarget) selectedBy(policy *unstructured.Unstructured) bool {
	if !t.found {
		return false
	}
	for _, m := range mapsAt(policy.Object, "spec", "targetSelectors") {
		group, ok := m["group"].(string)
		if !ok {
			group = gatewayGroup
		}
		if group != t.ref.gk.Group || m["kind"] != t.ref.gk.Kind {
			continue
		}
		var ls metav1.LabelSelector // its matchLabels and matchExpressions
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(m, &ls); err != nil {
			continue
		}
		if sel, err := metav1.LabelSelectorAsSelector(&ls); err == nil && sel.Matches(t.labels) {
			return true
		}
	}
	return false
}

// via says how a policy reaches the object it is listed for: "this httproute", "gateway/public",
// "gateway/public · listener https".
func (t *policyTarget) via(sections []string) string {
	s := t.ref.label()
	if t.self {
		s = "this " + strings.ToLower(t.ref.gk.Kind)
	}
	if len(sections) == 0 {
		return s
	}
	word := sectionWords[t.ref.gk]
	if word == "" {
		word = "section"
	}
	return s + " · " + word + " " + strings.Join(sections, ", ")
}

// policyHealth is the health and status a policy's controllers give it (`status.ancestors`, one per
// Gateway): the worst one. ok = false when the object has no such status.
func policyHealth(obj map[string]any) (health ketuiv1.Health, status string, ok bool) {
	for _, a := range mapsAt(obj, "status", "ancestors") {
		h, s := ancestorHealth(mapsAt(a, "conditions"))
		if !ok || worst(health, h) != health {
			health, status = h, s
		}
		ok = true
	}
	return health, status, ok
}

func ancestorHealth(conditions []map[string]any) (ketuiv1.Health, string) {
	byType := map[any]map[string]any{}
	for _, c := range conditions {
		byType[c["type"]] = c
	}
	reason := func(c map[string]any, fallback string) string {
		r, _ := c["reason"].(string)
		return firstNonEmpty(r, fallback)
	}
	for _, t := range []string{"Accepted", "ResolvedRefs"} {
		if c := byType[t]; c["status"] == "False" {
			return hError, reason(c, "Not"+t)
		}
	}
	for _, t := range []string{"Overridden", "Warning"} {
		if c := byType[t]; c["status"] == "True" {
			return hWarning, reason(c, t)
		}
	}
	if byType["Accepted"]["status"] == "True" {
		return hOK, "Accepted"
	}
	return hUnknown, ""
}
