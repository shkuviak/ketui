package config

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

func openTest(t *testing.T, dir string) *Store {
	t.Helper()
	s, err := Open(dir, nil, WithRelations(kube.RelationNames()))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func findLayout(t *testing.T, ls []*ketuiv1.Layout, group, kind string) *ketuiv1.Layout {
	t.Helper()
	for _, l := range ls {
		if l.GetKind().GetGroup() == group && l.GetKind().GetKind() == kind {
			return l
		}
	}
	t.Fatalf("no layout %s/%s", group, kind)
	return nil
}

func findPreset(t *testing.T, l *ketuiv1.Layout, name string) *ketuiv1.LayoutPreset {
	t.Helper()
	for _, p := range l.GetPresets() {
		if p.GetName() == name {
			return p
		}
	}
	t.Fatalf("%s: no preset %q", KindLabel(l.GetKind()), name)
	return nil
}

func presetNames(l *ketuiv1.Layout) string {
	var n []string
	for _, p := range l.GetPresets() {
		n = append(n, p.GetName())
	}
	return strings.Join(n, ",")
}

// panesOf returns the preset's Panes in depth-first order as id -> pane, plus the order.
func panesOf(t *testing.T, p *ketuiv1.LayoutPreset) (map[string]*ketuiv1.LayoutPane, []string) {
	t.Helper()
	flat, err := flatten(p)
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]*ketuiv1.LayoutPane{}
	var order []string
	for _, f := range flat {
		m[f.pane.GetId()] = f.pane
		order = append(order, f.pane.GetId())
	}
	return m, order
}

// shape renders a tree compactly: row[60,40](main,column[55,45](pods,events)).
func shape(n *ketuiv1.LayoutNode) string {
	if p := n.GetPane(); p != nil {
		return p.GetId()
	}
	sp := n.GetSplit()
	dir := "row"
	if sp.GetDirection() == ketuiv1.SplitDirection_SPLIT_DIRECTION_COLUMN {
		dir = "column"
	}
	var sizes, kids []string
	for _, s := range sp.GetSizes() {
		sizes = append(sizes, strconv.FormatFloat(s, 'f', -1, 64))
	}
	for _, c := range sp.GetChildren() {
		kids = append(kids, shape(c))
	}
	return dir + "[" + strings.Join(sizes, ",") + "](" + strings.Join(kids, ",") + ")"
}

func TestBuiltinPresets(t *testing.T) {
	rels := newRelationSet(kube.RelationNames())
	for _, b := range builtinPresets() {
		if err := validatePresets(b.kind, b.presets, rels); err != nil {
			t.Fatalf("builtin invalid: %v", err)
		}
	}
	ls := BuiltinLayouts()
	if len(ls) != 17 {
		t.Fatalf("got %d builtin layouts", len(ls))
	}
	want := map[string]string{
		"apps/Deployment overview":                     "row[60,40](main,column[55,45](pods,events))",
		"apps/Deployment debug":                        "row[45,55](main,column[35,65](pods,logs))",
		"v1/Pod overview":                              "row[60,40](main,column[50,50](containers,events))",
		"v1/Pod debug":                                 "row[45,55](main,column[25,50,25](containers,logs,events))",
		"v1/Node debug":                                "row[45,55](main,column[50,50](pods,metrics))",
		"v1/ConfigMap overview":                        "row[60,40](main,pods)",
		"v1/PersistentVolumeClaim overview":            "row[60,40](main,column[50,50](pods,pv))",
		"batch/CronJob overview":                       "row[60,40](main,column[55,45](owned,events))",
		"autoscaling/HorizontalPodAutoscaler overview": "row[60,40](main,column[35,65](target,events))",
		"gateway.networking.k8s.io/HTTPRoute overview": "row[60,40](main,column[40,25,35](policies,backends,events))",
		"gateway.networking.k8s.io/GRPCRoute overview": "row[60,40](main,column[40,25,35](policies,backends,events))",
		"gateway.networking.k8s.io/TLSRoute overview":  "row[60,40](main,column[40,25,35](policies,backends,events))",
		"default overview":                             "row[60,40](main,column[55,45](owned,events))",
	}
	got := map[string]string{}
	for _, l := range ls {
		if !l.GetBuiltin() {
			t.Fatalf("%s not builtin", KindLabel(l.Kind))
		}
		for _, p := range l.GetPresets() {
			if !p.GetBuiltin() || p.GetOverridden() {
				t.Fatalf("flags: %v", p)
			}
			got[KindLabel(l.Kind)+" "+p.GetName()] = shape(p.GetRoot())
		}
	}
	for k, w := range want {
		if got[k] != w {
			t.Errorf("%s: got %s, want %s", k, got[k], w)
		}
	}
	if names := presetNames(findLayout(t, ls, "", "Secret")); names != "overview" {
		t.Errorf("Secret presets %s", names)
	}
	// drives_next is derived from the default sources.
	dep := findLayout(t, ls, "apps", "Deployment")
	m, _ := panesOf(t, findPreset(t, dep, "overview"))
	if !m["main"].DrivesNext || !m["pods"].DrivesNext || m["events"].DrivesNext {
		t.Errorf("overview drivesNext: main=%v pods=%v events=%v", m["main"].DrivesNext, m["pods"].DrivesNext, m["events"].DrivesNext)
	}
	m, _ = panesOf(t, findPreset(t, findLayout(t, ls, "", "Pod"), "debug"))
	if !m["containers"].DrivesNext || m["logs"].DrivesNext || m["events"].DrivesNext {
		t.Errorf("pod debug drivesNext wrong")
	}
	for _, p := range m {
		if p.Source != "" {
			t.Errorf("builtin pane %s has explicit source", p.Id)
		}
	}
}

const v2File = `version: 2
layouts:
  - kind: { group: apps, kind: Deployment }
    presets:
      - name: overview
        root:
          split: row
          sizes: [3, 1]
          children:
            - pane: { id: main, view: primary, sort: { column: name } }
            - split: column
              sizes: [50, 50]
              children:
                - pane: { id: pods, view: relation, relation: pods, columns: [name, status], filter: web, drivesNext: false }
                - pane: { view: logs, source: pods, drivesNext: true }
      - name: mine
        root: { pane: { view: primary } }
  - kind: {}
    presets:
      - name: extra
        root:
          split: column
          sizes: [50, 50]
          children:
            - pane: { view: primary }
            - pane: { view: yaml }
  - kind: { group: example.com, kind: Widget }
    presets:
      - name: w
        root: { pane: { id: x, view: primary } }
`

func TestParseV2(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, LayoutsFile, v2File)
	s := openTest(t, dir)
	ls := s.Layouts()
	if len(ls) != len(BuiltinLayouts())+1 {
		t.Fatalf("got %d layouts", len(ls))
	}
	dep := ls[0]
	if dep.Kind.Kind != "Deployment" || dep.Builtin || presetNames(dep) != "overview,debug,mine" {
		t.Fatalf("deployment: builtin=%v presets=%s", dep.Builtin, presetNames(dep))
	}
	ov := dep.Presets[0]
	if ov.Builtin || !ov.Overridden {
		t.Fatalf("overview flags %v %v", ov.Builtin, ov.Overridden)
	}
	if !dep.Presets[1].Builtin || dep.Presets[2].Builtin || dep.Presets[2].Overridden {
		t.Fatal("debug/mine flags")
	}
	if got := shape(ov.Root); got != "row[75,25](main,column[50,50](pods,p1))" {
		t.Fatalf("shape %s", got)
	}
	m, _ := panesOf(t, ov)
	if m["main"].Sort.GetColumn() != "name" || strings.Join(m["pods"].Columns, ",") != "name,status" || m["pods"].Filter != "web" {
		t.Fatal("table options lost")
	}
	// drivesNext from the file is ignored and derived instead.
	if !m["pods"].DrivesNext || m["p1"].DrivesNext || m["p1"].Source != "pods" || m["p1"].View != "logs" {
		t.Fatalf("panes: %v %v", m["pods"], m["p1"])
	}
	if p := findPreset(t, dep, "mine"); p.Root.GetPane().GetId() != "p1" {
		t.Fatalf("id not assigned: %v", p)
	}
	def := findLayout(t, ls, "", "")
	if presetNames(def) != "overview,extra" || def.Builtin {
		t.Fatalf("default: %s", presetNames(def))
	}
	if w := ls[len(ls)-1]; w.Kind.Kind != "Widget" || w.Builtin || presetNames(w) != "w" {
		t.Fatalf("custom kind: %v", w)
	}
	if !findLayout(t, ls, "apps", "StatefulSet").Builtin {
		t.Fatal("StatefulSet should stay builtin")
	}
}

func TestAssignIDsSkipsTaken(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, LayoutsFile, `version: 2
layouts:
  - kind: { kind: Foo }
    presets:
      - name: a
        root:
          split: row
          sizes: [1, 1, 1]
          children:
            - pane: { view: primary }
            - pane: { id: p1, view: yaml }
            - pane: { view: describe }
`)
	s := openTest(t, dir)
	_, order := panesOf(t, findLayout(t, s.Layouts(), "", "Foo").Presets[0])
	if strings.Join(order, ",") != "p2,p1,p3" {
		t.Fatalf("ids %v", order)
	}
}

func TestV1Conversion(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, LayoutsFile, `
layouts:
  - kind: { group: apps, kind: Deployment }
    panes:
      - { relation: pods }
      - { relation: events }
      - { relation: configmaps, drivesNext: false, title: CMs }
      - { relation: secrets }
      - { relation: pods }
  - kind: { kind: PersistentVolumeClaim }
    panes: [ { relation: pv } ]
  - kind: { kind: Pod }
    panes: [ { relation: events, drivesNext: true }, { relation: node } ]
`)
	s := openTest(t, dir)
	ls := s.Layouts()
	dep := findLayout(t, ls, "apps", "Deployment")
	if presetNames(dep) != "overview,debug,default" {
		t.Fatalf("presets %s", presetNames(dep))
	}
	p := findPreset(t, dep, "default")
	if got := shape(p.Root); got != "row[60,40](main,column[20,20,20,20,20](pods,events,configmaps,secrets,pods-2))" {
		t.Fatalf("shape %s", got)
	}
	m, _ := panesOf(t, p)
	src := map[string]string{"pods": "main", "events": "pods", "configmaps": "pods", "secrets": "pods", "pods-2": "secrets"}
	for id, w := range src {
		if m[id].Source != w || m[id].View != ViewRelation {
			t.Errorf("%s: source %q view %q, want %q", id, m[id].Source, m[id].View, w)
		}
	}
	drives := map[string]bool{"main": true, "pods": true, "events": false, "configmaps": false, "secrets": true, "pods-2": false}
	for id, w := range drives {
		if m[id].DrivesNext != w {
			t.Errorf("%s drivesNext=%v want %v", id, m[id].DrivesNext, w)
		}
	}
	if m["configmaps"].Title != "CMs" {
		t.Error("title lost")
	}
	if got := shape(findPreset(t, findLayout(t, ls, "", "PersistentVolumeClaim"), "default").Root); got != "row[60,40](main,pv)" {
		t.Fatalf("single pane: %s", got)
	}
	pm, _ := panesOf(t, findPreset(t, findLayout(t, ls, "", "Pod"), "default"))
	if pm["node"].Source != "events" {
		t.Fatalf("explicit drivesNext: node source %q", pm["node"].Source)
	}

	// Saving writes the whole file as v2.
	if _, err := s.SaveLayoutPreset(&ketuiv1.KindRef{Kind: "Node"}, primaryOnly("x"), false); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(filepath.Join(dir, LayoutsFile))
	if !strings.HasPrefix(string(data), "version: 2\n") || strings.Contains(string(data), "panes:") {
		t.Fatalf("not v2:\n%s", data)
	}
	s2 := openTest(t, dir)
	if !proto.Equal(&ketuiv1.GetLayoutsResponse{Layouts: s.Layouts()}, &ketuiv1.GetLayoutsResponse{Layouts: s2.Layouts()}) {
		t.Fatal("v2 rewrite doesn't round trip")
	}
}

func primaryOnly(name string) *ketuiv1.LayoutPreset {
	return &ketuiv1.LayoutPreset{Name: name, Root: primaryPane()}
}

func pn(id, view string, mods ...func(*ketuiv1.LayoutPane)) *ketuiv1.LayoutNode {
	p := &ketuiv1.LayoutPane{Id: id, View: view}
	for _, m := range mods {
		m(p)
	}
	return paneNode(p)
}

func src(s string) func(*ketuiv1.LayoutPane) { return func(p *ketuiv1.LayoutPane) { p.Source = s } }
func rel(r string) func(*ketuiv1.LayoutPane) { return func(p *ketuiv1.LayoutPane) { p.Relation = r } }

func TestValidationRules(t *testing.T) {
	two := []float64{50, 50}
	cases := []struct {
		name string
		p    *ketuiv1.LayoutPreset
		want string
	}{
		{"bad name", &ketuiv1.LayoutPreset{Name: "Debug", Root: primaryPane()},
			`apps/Deployment preset "Debug": name must match [a-z0-9-]{1,32}`},
		{"long name", &ketuiv1.LayoutPreset{Name: strings.Repeat("a", 33), Root: primaryPane()},
			`name must match [a-z0-9-]{1,32}`},
		{"no root", &ketuiv1.LayoutPreset{Name: "x"}, `apps/Deployment preset "x": missing root`},
		{"no primary", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "yaml"), pn("b", "logs"))},
			`apps/Deployment preset "x": 0 primary panes, want exactly one`},
		{"two primaries", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("b", "primary"))},
			`apps/Deployment preset "x": 2 primary panes, want exactly one`},
		{"empty id", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("", "logs"))},
			`apps/Deployment preset "x": pane at root.children[1]: id is empty`},
		{"duplicate id", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("a", "logs"))},
			`apps/Deployment preset "x": pane "a": duplicate id`},
		{"unknown view", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("b", "terminal"))},
			`pane "b": unknown view "terminal"`},
		{"missing view", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("b", ""))},
			`pane "b": view is required`},
		{"relation missing", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("b", "relation"))},
			`pane "b": relation view needs a relation`},
		{"relation unknown", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("b", "relation", rel("podz")))},
			`apps/Deployment preset "x": pane "b": unknown relation "podz"`},
		{"unknown source", &ketuiv1.LayoutPreset{Name: "debug", Root: row(two, pn("main", "primary"), pn("logs", "logs", src("pod")))},
			`apps/Deployment preset "debug": pane "logs": unknown source "pod"`},
		{"self source", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), pn("b", "logs", src("b")))},
			`pane "b": source is itself`},
		{"primary source", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary", src("b")), pn("b", "yaml"))},
			`pane "a": the primary pane can't have a source`},
		{"cycle", &ketuiv1.LayoutPreset{Name: "x", Root: row([]float64{1, 1, 1}, pn("m", "primary"), pn("a", "relation", rel("pods"), src("b")), pn("b", "relation", rel("pods"), src("a")))},
			`apps/Deployment preset "x": pane "a": sources form a cycle (a -> b -> a)`},
		{"cycle via default", &ketuiv1.LayoutPreset{Name: "x", Root: row([]float64{1, 1, 1}, pn("m", "primary"), pn("a", "relation", rel("pods"), src("b")), pn("b", "relation", rel("pods")))},
			`sources form a cycle (a -> b -> a)`},
		{"one child", &ketuiv1.LayoutPreset{Name: "x", Root: row([]float64{100}, pn("a", "primary"))},
			`apps/Deployment preset "x": split at root: needs at least 2 children, has 1`},
		{"sizes mismatch", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), column([]float64{100}, pn("b", "yaml"), pn("c", "logs")))},
			`split at root.children[1]: 1 sizes for 2 children`},
		{"zero size", &ketuiv1.LayoutPreset{Name: "x", Root: row([]float64{100, 0}, pn("a", "primary"), pn("b", "yaml"))},
			`split at root: sizes[1] is 0, must be > 0`},
		{"no direction", &ketuiv1.LayoutPreset{Name: "x", Root: splitNode(0, two, pn("a", "primary"), pn("b", "yaml"))},
			`split at root: direction must be row or column`},
		{"empty node", &ketuiv1.LayoutPreset{Name: "x", Root: row(two, pn("a", "primary"), &ketuiv1.LayoutNode{})},
			`root.children[1]: empty node`},
		{"too many panes", &ketuiv1.LayoutPreset{Name: "x", Root: row([]float64{1, 1, 1, 1, 1, 1, 1, 1, 1},
			pn("m", "primary"), pn("a", "yaml"), pn("b", "yaml"), pn("c", "yaml"), pn("d", "yaml"), pn("e", "yaml"), pn("f", "yaml"), pn("g", "yaml"), pn("h", "yaml"))},
			`apps/Deployment preset "x": 9 panes, at most 8 allowed`},
	}
	s := openTest(t, t.TempDir())
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := s.SaveLayoutPreset(&ketuiv1.KindRef{Group: "apps", Kind: "Deployment"}, c.p, false)
			var ve *ValidationError
			if !errors.As(err, &ve) {
				t.Fatalf("got %v, want ValidationError", err)
			}
			if !strings.Contains(err.Error(), c.want) {
				t.Fatalf("got %q, want it to contain %q", err, c.want)
			}
		})
	}
	if _, err := os.Stat(s.Path(LayoutsFile)); !os.IsNotExist(err) {
		t.Fatal("invalid saves must not write the file")
	}
}

func TestValidationOnLoad(t *testing.T) {
	cases := map[string]string{
		"duplicate preset": "version: 2\nlayouts:\n  - kind: {kind: Foo}\n    presets:\n      - {name: a, root: {pane: {view: primary}}}\n      - {name: a, root: {pane: {view: primary}}}\n",
		"bad split":        "version: 2\nlayouts:\n  - kind: {kind: Foo}\n    presets:\n      - {name: a, root: {split: diagonal, sizes: [1, 1], children: [{pane: {view: primary}}, {pane: {view: yaml}}]}}\n",
		"split and pane":   "version: 2\nlayouts:\n  - kind: {kind: Foo}\n    presets:\n      - {name: a, root: {split: row, pane: {view: primary}}}\n",
		"unknown source":   "version: 2\nlayouts:\n  - kind: {group: apps, kind: Deployment}\n    presets:\n      - {name: debug, root: {split: row, sizes: [1, 1], children: [{pane: {view: primary}}, {pane: {id: logs, view: logs, source: pod}}]}}\n",
		"unknown field":    "version: 2\nlayouts:\n  - kind: {kind: Foo}\n    presets:\n      - {name: a, root: {pane: {view: primary, colour: red}}}\n",
		"v1 in v2":         "version: 2\nlayouts:\n  - kind: {kind: Foo}\n    panes: [{relation: pods}]\n",
		"v2 without ver":   "layouts:\n  - kind: {kind: Foo}\n    presets: [{name: a, root: {pane: {view: primary}}}]\n",
		"bad version":      "version: 3\nlayouts: []\n",
		"v1 no relation":   "layouts:\n  - kind: {kind: X}\n    panes: [ {title: no relation} ]\n",
		"v1 bad relation":  "layouts:\n  - kind: {kind: X}\n    panes: [ {relation: nope} ]\n",
	}
	want := map[string]string{
		"duplicate preset": `layouts.yaml: v1/Foo preset "a": duplicate preset name`,
		"bad split":        `layouts.yaml: v1/Foo preset "a": split at root: split must be row or column, got "diagonal"`,
		"split and pane":   `layouts.yaml: v1/Foo preset "a": root: a node is either a split or a pane, not both`,
		"unknown source":   `layouts.yaml: apps/Deployment preset "debug": pane "logs": unknown source "pod"`,
		"unknown field":    `unknown field "colour"`,
		"v1 in v2":         `layouts.yaml: layouts[0] (v1/Foo): panes is the v1 format; use presets`,
		"v2 without ver":   `presets need version: 2`,
		"bad version":      `layouts.yaml: unsupported version 3`,
		"v1 no relation":   `layouts.yaml: layouts[0] (v1/X): panes[0]: relation is required`,
		"v1 bad relation":  `layouts.yaml: v1/X preset "default": pane "nope": unknown relation "nope"`,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeFile(t, dir, LayoutsFile, content)
			s, err := Open(dir, nil, WithRelations(kube.RelationNames()))
			if err == nil || !strings.Contains(err.Error(), want[name]) {
				t.Fatalf("got %v, want %q", err, want[name])
			}
			if len(s.Layouts()) != len(BuiltinLayouts()) || !s.Layouts()[0].Builtin {
				t.Fatal("invalid file should leave the built-ins")
			}
		})
	}
}

func TestSaveDeleteMerge(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	dep := &ketuiv1.KindRef{Group: "apps", Version: "v1", Kind: "Deployment"}
	custom := &ketuiv1.LayoutPreset{Name: "overview", Builtin: true, Root: row([]float64{1, 3},
		pn("main", "primary"), pn("y", "yaml", func(p *ketuiv1.LayoutPane) { p.DrivesNext = true }))}

	// Override a built-in.
	l, err := s.SaveLayoutPreset(dep, custom, false)
	if err != nil {
		t.Fatal(err)
	}
	if l.Builtin || presetNames(l) != "overview,debug" || !l.Presets[0].Overridden || l.Presets[0].Builtin || !l.Presets[1].Builtin {
		t.Fatalf("override: %v", l)
	}
	if got := shape(l.Presets[0].Root); got != "row[25,75](main,y)" {
		t.Fatalf("sizes not normalised: %s", got)
	}
	m, _ := panesOf(t, l.Presets[0])
	if m["y"].DrivesNext || !m["main"].DrivesNext {
		t.Fatal("drives_next must be derived, not stored")
	}
	if !proto.Equal(l, findLayout(t, s.Layouts(), "apps", "Deployment")) {
		t.Fatal("store not updated")
	}

	// create=true refuses names in use, built-in or user.
	for _, name := range []string{"debug", "overview"} {
		if _, err := s.SaveLayoutPreset(dep, primaryOnly(name), true); !errors.Is(err, ErrPresetExists) {
			t.Fatalf("%s: got %v", name, err)
		}
	}
	if _, err := s.SaveLayoutPreset(dep, primaryOnly("mine"), true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveLayoutPreset(dep, primaryOnly("mine"), true); !errors.Is(err, ErrPresetExists) || err.Error() != `apps/Deployment preset "mine": already exists` {
		t.Fatalf("got %v", err)
	}
	// Replace in place without create.
	if l, err = s.SaveLayoutPreset(dep, primaryOnly("zzz"), false); err != nil {
		t.Fatal(err)
	}
	replacement := &ketuiv1.LayoutPreset{Name: "mine", Root: row([]float64{50, 50}, pn("main", "primary"), pn("d", "describe"))}
	if l, err = s.SaveLayoutPreset(dep, replacement, false); err != nil || presetNames(l) != "overview,debug,mine,zzz" {
		t.Fatalf("%v %s", err, presetNames(l))
	}

	// Delete: built-in refused, override reverted, user preset removed, unknown not found.
	if _, err := s.DeleteLayoutPreset(dep, "debug"); !errors.Is(err, ErrBuiltinPreset) {
		t.Fatalf("got %v", err)
	}
	if _, err := s.DeleteLayoutPreset(dep, "nope"); !errors.Is(err, ErrPresetNotFound) {
		t.Fatalf("got %v", err)
	}
	if l, err = s.DeleteLayoutPreset(dep, "overview"); err != nil {
		t.Fatal(err)
	}
	if !l.Presets[0].Builtin || l.Presets[0].Overridden || shape(l.Presets[0].Root) != "row[60,40](main,column[55,45](pods,events))" {
		t.Fatalf("override not reverted: %v", l.Presets[0])
	}
	if l, err = s.DeleteLayoutPreset(dep, "mine"); err != nil || presetNames(l) != "overview,debug,zzz" || l.Builtin {
		t.Fatalf("%v %s", err, presetNames(l))
	}
	if l, err = s.DeleteLayoutPreset(dep, "zzz"); err != nil || !l.Builtin {
		t.Fatalf("%v %v", err, l)
	}

	// A custom kind disappears with its last preset; the default Layout is the empty kind.
	widget := &ketuiv1.KindRef{Group: "example.com", Kind: "Widget"}
	if _, err := s.SaveLayoutPreset(widget, primaryOnly("w"), true); err != nil {
		t.Fatal(err)
	}
	if n := len(s.Layouts()); n != len(BuiltinLayouts())+1 {
		t.Fatalf("got %d layouts", n)
	}
	if l, err = s.DeleteLayoutPreset(widget, "w"); err != nil || len(l.Presets) != 0 {
		t.Fatalf("%v %v", err, l)
	}
	if n := len(s.Layouts()); n != len(BuiltinLayouts()) {
		t.Fatalf("got %d layouts", n)
	}
	if l, err = s.SaveLayoutPreset(nil, primaryOnly("plain"), false); err != nil || presetNames(l) != "overview,plain" || l.Kind.GetKind() != "" {
		t.Fatalf("%v %v", err, l)
	}

	// Everything survives a reload.
	s2 := openTest(t, dir)
	if !proto.Equal(&ketuiv1.GetLayoutsResponse{Layouts: s.Layouts()}, &ketuiv1.GetLayoutsResponse{Layouts: s2.Layouts()}) {
		t.Fatal("not persisted")
	}
}

func TestSaveKeepsUnknownKeys(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, LayoutsFile, "theme:\n  accent: teal\n  sizes: [1, 2]\nnote: hand-written\n"+v2File)
	s := openTest(t, dir)
	before := s.Layouts()
	if _, err := s.SaveLayoutPreset(&ketuiv1.KindRef{Kind: "Pod"}, primaryOnly("solo"), true); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dir, LayoutsFile))
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"version: 2\n", "theme:\n  accent: teal\n  sizes:\n  - 1\n  - 2\n", "note: hand-written\n", "name: solo"} {
		if !strings.Contains(string(data), w) {
			t.Fatalf("missing %q in:\n%s", w, data)
		}
	}
	if fi, _ := os.Stat(filepath.Join(dir, LayoutsFile)); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("perm %v", fi.Mode().Perm())
	}
	s2 := openTest(t, dir)
	after := s2.Layouts()
	if !proto.Equal(findLayout(t, before, "apps", "Deployment"), findLayout(t, after, "apps", "Deployment")) {
		t.Fatal("Deployment changed by an unrelated save")
	}
	if presetNames(findLayout(t, after, "", "Pod")) != "overview,debug,solo" {
		t.Fatal("solo not saved")
	}
}

func TestSaveRefusesBrokenFile(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	writeFile(t, dir, LayoutsFile, "version: 2\nlayouts: [ {kind: {kind: X}, presets: [ {name: BAD, root: {pane: {view: primary}}} ]} ]\n")
	_, err := s.SaveLayoutPreset(&ketuiv1.KindRef{Kind: "Pod"}, primaryOnly("a"), false)
	if !errors.Is(err, ErrLayoutsFileBroken) || !strings.Contains(err.Error(), `v1/X preset "BAD"`) {
		t.Fatalf("got %v", err)
	}
	if _, err := s.DeleteLayoutPreset(&ketuiv1.KindRef{Kind: "Pod"}, "a"); !errors.Is(err, ErrLayoutsFileBroken) {
		t.Fatalf("got %v", err)
	}
}

func TestLayoutsWatch(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := s.Watch(ctx); err != nil {
		t.Fatal(err)
	}
	ch := s.Subscribe(ctx, TopicLayouts)

	// Our own save notifies once, and the watcher doesn't fire again for it.
	if _, err := s.SaveLayoutPreset(&ketuiv1.KindRef{Kind: "Pod"}, primaryOnly("a"), true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, ch)
	select {
	case <-ch:
		t.Fatal("own write triggered a reload")
	case <-time.After(400 * time.Millisecond):
	}
	if _, err := s.DeleteLayoutPreset(&ketuiv1.KindRef{Kind: "Pod"}, "a"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, ch)
	select {
	case <-ch:
		t.Fatal("own delete triggered a reload")
	case <-time.After(400 * time.Millisecond):
	}

	// A hand edit is picked up; an invalid one keeps the previous Layouts.
	writeFile(t, dir, LayoutsFile, "version: 2\nlayouts: [ {kind: {kind: Pod}, presets: [ {name: hand, root: {pane: {view: primary}}} ]} ]\n")
	waitFor(t, ch)
	if presetNames(findLayout(t, s.Layouts(), "", "Pod")) != "overview,debug,hand" {
		t.Fatal("hand edit not loaded")
	}
	writeFile(t, dir, LayoutsFile, "version: 2\nlayouts: [ {kind: {kind: Pod}, presets: [ {name: hand, root: {pane: {view: logs}}} ]} ]\n")
	waitFor(t, ch) // notifies, so clients can report LayoutsError
	if presetNames(findLayout(t, s.Layouts(), "", "Pod")) != "overview,debug,hand" {
		t.Fatal("invalid file should keep the previous Layouts")
	}
	if e := s.LayoutsError(); !strings.Contains(e, "layouts.yaml") || !strings.Contains(e, "primary") {
		t.Fatalf("LayoutsError = %q", e)
	}
	// The same invalid content again doesn't notify twice.
	writeFile(t, dir, LayoutsFile, "version: 2\nlayouts: [ {kind: {kind: Pod}, presets: [ {name: hand, root: {pane: {view: logs}}} ]} ]\n# touched\n")
	time.Sleep(50 * time.Millisecond)
	// A valid edit clears it.
	writeFile(t, dir, LayoutsFile, "version: 2\nlayouts: []\n")
	deadline := time.Now().Add(3 * time.Second)
	for s.LayoutsError() != "" && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if s.LayoutsError() != "" {
		t.Fatal("valid edit should clear LayoutsError")
	}
}
