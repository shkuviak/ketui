package kube

import (
	"encoding/json"
	"flag"
	"maps"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Contract cases shared with the web mock transport (testdata/contract/README.md): the mock the
// Frontend's tests run against must follow these rules too.

func readContract(t *testing.T, name string, v any) {
	t.Helper()
	b, err := os.ReadFile("../../testdata/contract/" + name)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

func TestContractPodStatus(t *testing.T) {
	var cases []struct {
		Name       string
		Phase      string
		Node       string
		Deleting   bool
		Containers []struct {
			State    string
			Ready    bool
			Restarts int32
		}
		Want struct{ Status, Health string }
	}
	readContract(t, "pod-status.json", &cases)
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			pod := &corev1.Pod{
				TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"},
				ObjectMeta: metav1.ObjectMeta{Name: "p", Namespace: "ns", UID: "u1"},
				Spec:       corev1.PodSpec{NodeName: c.Node},
				Status:     corev1.PodStatus{Phase: corev1.PodPhase(c.Phase)},
			}
			if c.Deleting {
				now := metav1.Now()
				pod.DeletionTimestamp = &now
			}
			for i, ct := range c.Containers {
				name := "c" + string(rune('0'+i))
				pod.Spec.Containers = append(pod.Spec.Containers, corev1.Container{Name: name, Image: "img"})
				cs := corev1.ContainerStatus{Name: name, Ready: ct.Ready, RestartCount: ct.Restarts}
				kind, reason, _ := strings.Cut(ct.State, ":")
				switch kind {
				case "running":
					cs.State.Running = &corev1.ContainerStateRunning{}
				case "waiting":
					cs.State.Waiting = &corev1.ContainerStateWaiting{Reason: reason}
				case "terminated":
					code := int32(1)
					if reason == "Completed" {
						code = 0
					}
					cs.State.Terminated = &corev1.ContainerStateTerminated{Reason: reason, ExitCode: code}
				}
				pod.Status.ContainerStatuses = append(pod.Status.ContainerStatuses, cs)
			}
			obj, err := runtime.DefaultUnstructuredConverter.ToUnstructured(pod)
			if err != nil {
				t.Fatal(err)
			}
			s := &ketuiv1.Summary{Fields: map[string]string{}}
			if err := summarizePod(s, &unstructured.Unstructured{Object: obj}); err != nil {
				t.Fatal(err)
			}
			health := strings.TrimPrefix(s.Health.String(), "HEALTH_")
			if s.Status != c.Want.Status || health != c.Want.Health {
				t.Errorf("got %s %s, want %s %s", s.Status, health, c.Want.Status, c.Want.Health)
			}
		})
	}
}

func TestContractHPA(t *testing.T) {
	var cases []struct {
		Name         string
		Spec, Status map[string]any
		Want         map[string]string
	}
	readContract(t, "hpa.json", &cases)
	for _, c := range cases {
		s := &ketuiv1.Summary{Fields: map[string]string{}}
		if err := summarizeHPA(s, &unstructured.Unstructured{Object: map[string]any{"spec": c.Spec, "status": c.Status}}); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		got := s.Fields
		got["health"] = strings.TrimPrefix(s.Health.String(), "HEALTH_")
		if !maps.Equal(got, c.Want) || s.Status != c.Want["status"] {
			t.Errorf("%s:\n got %v (%s)\nwant %v", c.Name, got, s.Status, c.Want)
		}
	}
}

func TestContractCapabilities(t *testing.T) {
	var want map[string][]string
	readContract(t, "capabilities.json", &want)
	for kind, caps := range want {
		group, k, _ := strings.Cut(kind, "/")
		gk := schema.GroupKind{Group: group, Kind: k}
		var got []string
		for _, c := range capabilitiesOf(gk, builtinSubresources[gk]) {
			got = append(got, strings.TrimPrefix(c.String(), "CAPABILITY_"))
		}
		slices.Sort(got)
		w := slices.Clone(caps)
		slices.Sort(w)
		if !slices.Equal(got, w) {
			t.Errorf("%s: got %v, want %v", kind, got, w)
		}
	}
}

// TestContractObjects: one object → its Summary and its Problem.
func TestContractObjects(t *testing.T) {
	var cases []struct {
		Name   string
		Object map[string]any
		Want   struct {
			Status, Health string
			Fields         map[string]string // absent: not compared
		}
		Problem *struct{ Severity, Reason string }
	}
	readContract(t, "objects.json", &cases)
	p := &problemStream{live: &live{m: &manager{}}}
	name := func(h ketuiv1.Health) string { return strings.TrimPrefix(h.String(), "HEALTH_") }
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			u := &unstructured.Unstructured{Object: c.Object}
			ki := builtinByGVK(u.GroupVersionKind())
			if ki == nil {
				ki = genericKindInfo(u.GroupVersionKind(), u)
			}
			s, err := summarize("ctx", ki, u)
			if err != nil {
				t.Fatal(err)
			}
			if s.Status != c.Want.Status || name(s.Health) != c.Want.Health {
				t.Errorf("got %s %s, want %s %s", s.Status, name(s.Health), c.Want.Status, c.Want.Health)
			}
			delete(s.Fields, colAge)
			if c.Want.Fields != nil && !maps.Equal(s.Fields, c.Want.Fields) {
				t.Errorf("fields:\n got %v\nwant %v", s.Fields, c.Want.Fields)
			}
			f := p.evaluate(ki.gvr, u, time.Now())
			switch {
			case f == nil && c.Problem == nil:
			case f == nil || c.Problem == nil:
				t.Errorf("Problem %+v, want %+v", f, c.Problem)
			case name(f.severity) != c.Problem.Severity || f.reason != c.Problem.Reason:
				t.Errorf("Problem %s %s, want %+v", name(f.severity), f.reason, *c.Problem)
			}
		})
	}
}

var updateContract = flag.Bool("update-contract", false, "rewrite the testdata/contract files that the Backend generates")

// checkGenerated compares a contract file with what the Backend says (rewritten first with -update-contract).
func checkGenerated[T any](t *testing.T, file string, got map[string]T) {
	t.Helper()
	if *updateContract {
		b, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile("../../testdata/contract/"+file, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var want map[string]T
	readContract(t, file, &want)
	for k, v := range got {
		if !reflect.DeepEqual(v, want[k]) {
			t.Errorf("%s: %s: got %v, want %v", file, k, v, want[k])
		}
	}
	for k := range want {
		if _, ok := got[k]; !ok {
			t.Errorf("%s: %s isn't one of the Backend's", file, k)
		}
	}
}

// TestContractColumns: the Column keys of each typed kind, in order. They are what Layouts,
// column filters (`restarts:>3`) and sorts name, so the mock must use the same ones.
func TestContractColumns(t *testing.T) {
	got := map[string][]string{}
	for gk, cols := range typedColumns {
		var keys []string
		for _, c := range cols {
			keys = append(keys, c.GetKey())
		}
		got[gk.Group+"/"+gk.Kind] = keys
	}
	checkGenerated(t, "columns.json", got)
}

type contractRelation struct {
	Title   string            `json:"title"`
	Target  string            `json:"target,omitempty"`
	Columns map[string]string `json:"columns,omitempty"` // key → title
}

// TestContractRelations: the Relations, and those of each kind in the order they are offered ("*": any
// other kind).
func TestContractRelations(t *testing.T) {
	rels := map[string]contractRelation{}
	for name, md := range relationMeta {
		r := contractRelation{Title: md.title, Target: md.target.GetKind()}
		for _, c := range md.columns {
			if r.Columns == nil {
				r.Columns = map[string]string{}
			}
			r.Columns[c.GetKey()] = c.GetTitle()
		}
		rels[name] = r
	}
	checkGenerated(t, "relations.json", rels)

	other := relationNames(schema.GroupKind{Kind: "*"})
	kinds := map[string][]string{"*": other}
	add := func(gk schema.GroupKind) {
		if names := relationNames(gk); !slices.Equal(names, other) {
			kinds[gk.Group+"/"+gk.Kind] = names
		}
	}
	for gk := range typedColumns {
		add(gk)
	}
	for gk := range linkRelations {
		add(gk)
	}
	checkGenerated(t, "kind-relations.json", kinds)
}
