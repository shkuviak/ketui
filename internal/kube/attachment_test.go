package kube

import (
	"encoding/json"
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

func fromJSON(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("%v in %s", err, s)
	}
	return m
}

func TestPolicyAttachment(t *testing.T) {
	gw := objectRef{gk: gkGateway, ns: "infra", name: "public"}
	whole := policyTarget{ref: gw, whole: true, found: true, labels: labels.Set{"tier": "edge"}}
	oneListener := policyTarget{ref: gw, sections: []string{"https"}}
	unknown := policyTarget{ref: gw, whole: true}
	const ref = `"group":"gateway.networking.k8s.io","kind":"Gateway","name":"public"`
	cases := []struct {
		name   string
		target policyTarget
		spec   string
		want   string // via; "" = not attached
	}{
		{"targetRefs", whole, `{"targetRefs":[{` + ref + `}]}`, "gateway/public"},
		{"older targetRef", whole, `{"targetRef":{` + ref + `}}`, "gateway/public"},
		{"another name", whole, `{"targetRefs":[{"group":"gateway.networking.k8s.io","kind":"Gateway","name":"other"}]}`, ""},
		{"another kind of that name", whole, `{"targetRefs":[{"group":"gateway.networking.k8s.io","kind":"HTTPRoute","name":"public"}]}`, ""},
		{"another group", whole, `{"targetRefs":[{"group":"","kind":"Gateway","name":"public"}]}`, ""},
		{"one listener", whole, `{"targetRefs":[{` + ref + `,"sectionName":"https"}]}`, "gateway/public · listener https"},
		{"two listeners", whole, `{"targetRefs":[{` + ref + `,"sectionName":"a"},{` + ref + `,"sectionName":"b"}]}`, "gateway/public · listener a, b"},
		{"the listener used", oneListener, `{"targetRefs":[{` + ref + `,"sectionName":"https"}]}`, "gateway/public · listener https"},
		{"a listener not used", oneListener, `{"targetRefs":[{` + ref + `,"sectionName":"http"}]}`, ""},
		{"all listeners", oneListener, `{"targetRefs":[{` + ref + `}]}`, "gateway/public"},
		{"labels", whole, `{"targetSelectors":[{"kind":"Gateway","matchLabels":{"tier":"edge"}}]}`, "gateway/public"},
		{"other labels", whole, `{"targetSelectors":[{"kind":"Gateway","matchLabels":{"tier":"internal"}}]}`, ""},
		{"labels of another kind", whole, `{"targetSelectors":[{"kind":"HTTPRoute","matchLabels":{"tier":"edge"}}]}`, ""},
		{"label expression", whole, `{"targetSelectors":[{"kind":"Gateway","matchExpressions":[{"key":"tier","operator":"In","values":["edge"]}]}]}`, "gateway/public"},
		{"label expression, no match", whole, `{"targetSelectors":[{"kind":"Gateway","matchExpressions":[{"key":"tier","operator":"DoesNotExist"}]}]}`, ""},
		{"labels not known yet", unknown, `{"targetSelectors":[{"kind":"Gateway"}]}`, ""},
		{"no target", whole, `{}`, ""},
	}
	for _, c := range cases {
		p := &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"namespace": "infra"}, "spec": fromJSON(t, c.spec)}}
		got := ""
		if sections, ok := c.target.attached(p); ok {
			got = c.target.via(sections)
		}
		if got != c.want {
			t.Errorf("%s: via %q, want %q", c.name, got, c.want)
		}
	}
}

func TestPolicyHealth(t *testing.T) {
	const ok = `{"type":"Accepted","status":"True","reason":"Accepted"}`
	cases := []struct {
		name, status string
		health       ketuiv1.Health
		want         string
	}{
		{"accepted", `{"ancestors":[{"conditions":[` + ok + `]}]}`, hOK, "Accepted"},
		{"refused", `{"ancestors":[{"conditions":[{"type":"Accepted","status":"False","reason":"Conflicted"}]}]}`, hError, "Conflicted"},
		{"overridden", `{"ancestors":[{"conditions":[` + ok + `,{"type":"Overridden","status":"True","reason":"Overridden"}]}]}`, hWarning, "Overridden"},
		{"unresolved", `{"ancestors":[{"conditions":[` + ok + `,{"type":"ResolvedRefs","status":"False","reason":"InvalidCACertificateRef"}]}]}`, hError, "InvalidCACertificateRef"},
		{"worst Gateway", `{"ancestors":[{"conditions":[` + ok + `]},{"conditions":[{"type":"Accepted","status":"False","reason":"Invalid"}]},{"conditions":[` + ok + `]}]}`, hError, "Invalid"},
		{"not a policy", `{"conditions":[` + ok + `]}`, hUnknown, ""},
	}
	for _, c := range cases {
		h, s, _ := policyHealth(map[string]any{"status": fromJSON(t, c.status)})
		if h != c.health || s != c.want {
			t.Errorf("%s: %v %q, want %v %q", c.name, h, s, c.health, c.want)
		}
	}
}

// Every policies entry must name a refs Relation of the same kind, and every name be a known Relation.
func TestLinkRelationsTable(t *testing.T) {
	for gk, lrs := range linkRelations {
		for _, lr := range lrs {
			if _, ok := relationMeta[lr.name]; !ok {
				t.Errorf("%s: unknown relation %q", gk, lr.name)
			}
			if (lr.refs == nil) == (lr.policies == nil) {
				t.Errorf("%s %s: needs refs or policies, not both", gk, lr.name)
			}
			for _, src := range lr.policies {
				if of, ok := linkRelationOf(gk, src.of); src.of != "" && (!ok || of.refs == nil) {
					t.Errorf("%s %s: %q is not a refs relation", gk, lr.name, src.of)
				}
			}
		}
	}
	want := []string{relPolicies, relBackends, relGateways, relOwner, relOwned, relEvents}
	for _, gk := range []schema.GroupKind{gkHTTPRoute, gkGRPCRoute, gkTLSRoute} {
		var got []string
		for _, info := range relationInfos(gk) {
			got = append(got, info.Name)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s relations = %v, want %v", gk, got, want)
		}
	}
}
