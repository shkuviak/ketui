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
	if runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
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
