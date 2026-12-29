package config

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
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

func TestUpdateContextPersists(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir, nil)
	on := true
	if err := s.UpdateContext("staging", ContextPatch{Protected: &on}); err != nil {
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
	if runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("perm %v", fi.Mode().Perm())
	}
}

// Each setting stands alone: an accent or a read-only round trip must not change the protection.
func TestContextSettingsAreIndependent(t *testing.T) {
	s, _ := Open(t.TempDir(), nil)
	set := func(name string, p ContextPatch) {
		t.Helper()
		if err := s.UpdateContext(name, p); err != nil {
			t.Fatal(err)
		}
	}
	want := func(name string, protected, readOnly bool) {
		t.Helper()
		if p, ro := s.Protection(name); p != protected || ro != readOnly {
			t.Fatalf("%s: protected=%v readOnly=%v, want %v %v", name, p, ro, protected, readOnly)
		}
	}
	on, off, teal, none := true, false, "teal", ""

	set("prod-eu", ContextPatch{Accent: &teal})
	want("prod-eu", true, false)
	if got := s.Accent("prod-eu"); got != "teal" {
		t.Fatalf("accent = %q", got)
	}

	set("staging", ContextPatch{ReadOnly: &on})
	want("staging", true, true)
	set("staging", ContextPatch{ReadOnly: &off})
	want("staging", false, false)

	set("prod-eu", ContextPatch{Protected: &off})
	want("prod-eu", false, false)

	set("dev", ContextPatch{Accent: &teal})
	set("dev", ContextPatch{Accent: &none})
	if _, ok := s.Config().Contexts["dev"]; ok {
		t.Fatal("an entry without settings should be removed")
	}
}

func TestSetProtectPattern(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir, nil)
	if err := s.SetProtectPattern("("); err == nil {
		t.Fatal("an invalid pattern should be refused")
	}
	if got := s.ProtectPattern(); got != DefaultProtectPattern {
		t.Fatalf("pattern = %q after a refused change", got)
	}
	if err := s.SetProtectPattern(""); err != nil {
		t.Fatal(err)
	}
	s2, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if p, _ := s2.Protection("prod-eu"); p {
		t.Fatal("an empty pattern should protect nothing, also after a restart")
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
		if l.Kind.Kind == "Pod" && l.Presets[len(l.Presets)-1].GetName() != "default" {
			t.Fatalf("not reloaded: %v", l)
		}
	}
	select {
	case <-cfgCh:
		t.Fatal("config subscriber should not be notified for layouts")
	default:
	}

	// Our own writes don't trigger a reload notification from the watcher.
	on := true
	if err := s.UpdateContext("x", ContextPatch{Protected: &on}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, cfgCh) // the direct notification from UpdateContext
	select {
	case <-cfgCh:
		t.Fatal("own write triggered a reload")
	case <-time.After(400 * time.Millisecond):
	}

	// Invalid edits keep the previous content.
	writeFile(t, dir, ConfigFile, "protectPattern: [\n")
	waitFor(t, cfgCh) // so that clients can report the error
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
