package kube

import (
	"encoding/json"
	"flag"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"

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

var updateContract = flag.Bool("update-contract", false, "rewrite testdata/contract/columns.json from typedColumns")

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
	if *updateContract {
		b, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile("../../testdata/contract/columns.json", append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var want map[string][]string
	readContract(t, "columns.json", &want)
	for kind, keys := range got {
		if !slices.Equal(keys, want[kind]) {
			t.Errorf("%s: got %v, want %v", kind, keys, want[kind])
		}
	}
	for kind := range want {
		if _, ok := got[kind]; !ok {
			t.Errorf("%s: in columns.json but not a typed kind", kind)
		}
	}
}
