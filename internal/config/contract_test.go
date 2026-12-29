package config

import (
	"encoding/json"
	"testing"

	"google.golang.org/protobuf/encoding/protojson"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/contract"
	"ketui/internal/kube"
)

// Cases shared with the Frontend, which validates a Layout while it is edited, and with the web mock
// (testdata/contract/README.md).

// A tree of layout-rules.json is valid when it has sources: the Pane each Pane follows.
func TestContractLayoutRules(t *testing.T) {
	var cases []struct {
		Name    string
		Root    json.RawMessage
		Sources map[string]string
	}
	contract.Read(t, "layout-rules.json", &cases)
	rels := newRelationSet(kube.RelationNames())
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			root := &ketuiv1.LayoutNode{}
			if err := protojson.Unmarshal(c.Root, root); err != nil {
				t.Fatal(err)
			}
			p := preset("x", root)
			err := checkPreset(p, rels)
			if valid := c.Sources != nil; (err == nil) != valid {
				t.Fatalf("got %v, want valid = %v", err, valid)
			}
			if err != nil {
				return
			}
			panes, _ := flatten(p)
			got := resolveSources(panes)
			for id, want := range c.Sources {
				if src, ok := got[id]; !ok || src != want {
					t.Errorf("%s follows %q, want %q", id, src, want)
				}
			}
			if len(got) != len(c.Sources) {
				t.Errorf("got %v, want %v", got, c.Sources)
			}
		})
	}
}

func TestContractBuiltinLayouts(t *testing.T) {
	type presetFile struct {
		Name string `json:"name"`
		Root any    `json:"root"`
	}
	got := map[string][]presetFile{}
	for _, l := range builtinPresets() {
		for _, p := range l.presets {
			b, err := protojson.Marshal(p.GetRoot())
			if err != nil {
				t.Fatal(err)
			}
			f := presetFile{Name: p.GetName()}
			if err := json.Unmarshal(b, &f.Root); err != nil {
				t.Fatal(err)
			}
			got[layoutKey(l.kind)] = append(got[layoutKey(l.kind)], f)
		}
	}
	contract.CheckGenerated(t, "builtin-layouts.json", got)
}
