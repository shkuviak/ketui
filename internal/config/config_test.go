package config

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDefaults(t *testing.T) {
	s, err := Open(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.ContextIdleSeconds(); got != 600 {
		t.Fatalf("idle = %d", got)
	}
	if p, ro := s.Protection("my-prod-eu"); !p || ro {
		t.Fatalf("prod context: protected=%v ro=%v", p, ro)
	}
	if p, _ := s.Protection("staging"); p {
		t.Fatal("staging should not be protected")
	}
	if len(s.Layouts()) != len(BuiltinLayouts()) {
		t.Fatal("layouts should be built-ins")
	}
	if s.UIState() != "" {
		t.Fatal("state should be empty")
	}
}

func TestConfigParseAndOverride(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, ConfigFile, `
protectPattern: "^live-"
contextIdleSeconds: 42
contexts:
  prod-eu: { protected: false }
  dev: { readOnly: true }
`)
	s, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if s.ContextIdleSeconds() != 42 {
		t.Fatal("idle")
	}
	if p, _ := s.Protection("prod-eu"); p {
		t.Fatal("explicit entry should override pattern")
	}
	if p, _ := s.Protection("live-1"); !p {
		t.Fatal("pattern should match live-1")
	}
	if p, ro := s.Protection("dev"); !p || !ro {
		t.Fatal("readOnly implies protected")
	}
}

func TestSetProtectionPersists(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir, nil)
	if err := s.SetProtection("staging", true, false); err != nil {
		t.Fatal(err)
	}
	s2, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if p, _ := s2.Protection("staging"); !p {
		t.Fatal("not persisted")
	}
	fi, _ := os.Stat(filepath.Join(dir, ConfigFile))
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("perm %v", fi.Mode().Perm())
	}
}

func TestStateRoundTrip(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir, nil)
	if err := s.SaveUIState(`{"v":1}`); err != nil {
		t.Fatal(err)
	}
	s2, _ := Open(dir, nil)
	if s2.UIState() != `{"v":1}` {
		t.Fatalf("got %q", s2.UIState())
	}
}

func TestLayoutsMerge(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, LayoutsFile, `
layouts:
  - kind: { group: apps, kind: Deployment }
    panes: [ { relation: events }, { relation: pods, title: My Pods } ]
  - kind: { group: example.com, kind: Widget }
    panes: [ { relation: owned } ]
`)
	s, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	ls := s.Layouts()
	if len(ls) != len(BuiltinLayouts())+1 {
		t.Fatalf("got %d layouts", len(ls))
	}
	if ls[0].Kind.Kind != "Deployment" || ls[0].Builtin || ls[0].Panes[0].Relation != "events" ||
		ls[0].Panes[0].Title != "Events" || ls[0].Panes[1].Title != "My Pods" {
		t.Fatalf("override not applied in place: %v", ls[0])
	}
	if !ls[1].Builtin {
		t.Fatal("StatefulSet should stay builtin")
	}
	last := ls[len(ls)-1]
	if last.Kind.Kind != "Widget" || last.Kind.Group != "example.com" {
		t.Fatalf("custom layout not appended: %v", last)
	}
}

func TestInvalidLayoutsRejected(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, LayoutsFile, "layouts:\n  - kind: {kind: X}\n    panes: [ {title: no relation} ]\n")
	if _, err := Open(dir, nil); err == nil {
		t.Fatal("expected error")
	}
}

func TestLiveReload(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := s.Watch(ctx); err != nil {
		t.Fatal(err)
	}
	layoutsCh := s.Subscribe(ctx, TopicLayouts)
	cfgCh := s.Subscribe(ctx, TopicConfig)

	writeFile(t, dir, LayoutsFile, "layouts:\n  - kind: {kind: Pod}\n    panes: [ {relation: node} ]\n")
	waitFor(t, layoutsCh)
	for _, l := range s.Layouts() {
		if l.Kind.Kind == "Pod" && l.Panes[0].Relation != "node" {
			t.Fatalf("not reloaded: %v", l)
		}
	}
	select {
	case <-cfgCh:
		t.Fatal("config subscriber should not be notified for layouts")
	default:
	}

	// Our own writes don't trigger a reload notification from the watcher.
	if err := s.SetProtection("x", true, false); err != nil {
		t.Fatal(err)
	}
	waitFor(t, cfgCh) // the direct notification from SetProtection
	select {
	case <-cfgCh:
		t.Fatal("own write triggered a reload")
	case <-time.After(400 * time.Millisecond):
	}

	// Invalid edits keep the previous content.
	writeFile(t, dir, ConfigFile, "protectPattern: [\n")
	time.Sleep(300 * time.Millisecond)
	if p, _ := s.Protection("x"); !p {
		t.Fatal("invalid file should keep previous config")
	}

	writeFile(t, dir, ConfigFile, "contextIdleSeconds: 5\n")
	waitFor(t, cfgCh)
	if s.ContextIdleSeconds() != 5 {
		t.Fatal("config not reloaded")
	}
}

func writeFile(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func waitFor(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for notification")
	}
}

func TestBuiltinLayoutsDrivesNext(t *testing.T) {
	want := map[string]bool{"pods": true, "owned": true, "events": false, "pv": false}
	for _, l := range BuiltinLayouts() {
		for _, p := range l.Panes {
			w, ok := want[p.Relation]
			if !ok {
				t.Fatalf("unexpected builtin relation %q", p.Relation)
			}
			if p.DrivesNext != w {
				t.Errorf("%s pane %s: drivesNext=%v, want %v", l.Kind.Kind, p.Relation, p.DrivesNext, w)
			}
		}
	}
}

func TestLayoutsDrivesNext(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, LayoutsFile, `
layouts:
  - kind: { group: apps, kind: Deployment }
    panes:
      - { relation: pods, drivesNext: false }
      - { relation: events, drivesNext: true }
  - kind: { kind: Pod }
    panes: [ { relation: services }, { relation: configmaps }, { relation: secrets }, { relation: pvcs }, { relation: owned }, { relation: node }, { relation: events }, { relation: pods } ]
  - kind: { kind: PersistentVolumeClaim }
    panes: [ { relation: pv } ]
`)
	s, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string][]bool{}
	for _, l := range s.Layouts() {
		if l.Builtin {
			continue
		}
		for _, p := range l.Panes {
			got[l.Kind.Kind] = append(got[l.Kind.Kind], p.DrivesNext)
		}
	}
	check := func(kind string, want ...bool) {
		t.Helper()
		if len(got[kind]) != len(want) {
			t.Fatalf("%s: got %v, want %v", kind, got[kind], want)
		}
		for i := range want {
			if got[kind][i] != want[i] {
				t.Fatalf("%s: got %v, want %v", kind, got[kind], want)
			}
		}
	}
	check("Deployment", false, true)                               // explicit values win
	check("Pod", true, true, true, true, true, false, false, true) // defaults by relation
	check("PersistentVolumeClaim", false)
}
