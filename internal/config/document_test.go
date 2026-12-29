package config

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Every file a user edits by hand goes through the same steps.
func TestFileLifecycle(t *testing.T) {
	for _, c := range []struct {
		name, valid, broken string
		problem             func(*Store) string
		kept                func(*testing.T, *Store) bool // the value of the valid content applies
	}{
		{ConfigFile, "contexts: {dev: {readOnly: true}}\n", "contexts: {dev: {readOnly: true}}\ntypo: 1\n",
			(*Store).ConfigError,
			func(t *testing.T, s *Store) bool { _, ro := s.Protection("dev"); return ro }},
		{LayoutsFile, "version: 2\nlayouts: [{kind: {kind: Pod}, presets: [{name: mine, root: {pane: {view: primary}}}]}]\n", "layouts: [\n",
			(*Store).LayoutsError,
			func(t *testing.T, s *Store) bool {
				return strings.Contains(presetNames(findLayout(t, s.Layouts(), "", "Pod")), "mine")
			}},
		{CommandsFile, "commands: [{id: a, command: x, kinds: [Pod]}]\n", "commands: [{id: a}]\n",
			(*Store).CommandsError,
			func(t *testing.T, s *Store) bool { _, ok := s.Command("a"); return ok }},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			writeFile(t, dir, c.name, c.valid)
			s := openTest(t, dir)
			var f file
			for _, d := range s.files() {
				if d.name() == c.name {
					f = d
				}
			}
			step := func(what, content string, wantChanged, wantProblem bool) {
				t.Helper()
				writeFile(t, dir, c.name, content)
				changed, err := f.load()
				if changed != wantChanged || (err != nil) != wantProblem || (c.problem(s) != "") != wantProblem {
					t.Fatalf("%s: changed=%v err=%v problem=%q", what, changed, err, c.problem(s))
				}
				if wantProblem && strings.Count(c.problem(s), c.name) != 1 {
					t.Fatalf("%s: the problem should name the file once: %q", what, c.problem(s))
				}
				if !c.kept(t, s) {
					t.Fatalf("%s: the last valid value is gone", what)
				}
			}
			step("same content", c.valid, false, false)
			step("broken", c.broken, true, true)
			step("still broken", c.broken, false, true)
			step("undone to the exact previous content", c.valid, true, false)
			step("same content again", c.valid, false, false)
		})
	}
}

func TestConfigSaveRefusesBrokenFile(t *testing.T) {
	const broken = "contexts: {prod: {readOnly: true}}\ntypo: 1\n"
	dir := t.TempDir()
	writeFile(t, dir, ConfigFile, broken)
	s, err := Open(dir, nil)
	if err == nil || s.ConfigError() == "" {
		t.Fatalf("a broken file should be reported: %v, %q", err, s.ConfigError())
	}
	red := "red"
	if err := s.UpdateContext("dev", ContextPatch{Accent: &red}); !errors.Is(err, ErrFileBroken) {
		t.Fatalf("UpdateContext: %v", err)
	}
	if err := s.SetProtectPattern("live"); !errors.Is(err, ErrFileBroken) {
		t.Fatalf("SetProtectPattern: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, ConfigFile)); string(got) != broken {
		t.Fatalf("the user's file was changed: %q", got)
	}
}

// A hand edit the watcher has not seen yet is not lost by a save.
func TestSaveKeepsUnseenEdit(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	writeFile(t, dir, ConfigFile, "contexts: {prod: {readOnly: true}}\n")
	red := "red"
	if err := s.UpdateContext("dev", ContextPatch{Accent: &red}); err != nil {
		t.Fatal(err)
	}
	if _, ro := s.Protection("prod"); !ro || s.Accent("dev") != "red" {
		t.Fatalf("config = %+v", s.Config())
	}
}

// The Frontend can always start again from an unreadable state.
func TestSaveUIStateReplacesBrokenFile(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, StateFile, "{")
	s, _ := Open(dir, nil)
	if err := s.SaveUIState("x"); err != nil {
		t.Fatal(err)
	}
	if got := openTest(t, dir).UIState(); got != "x" {
		t.Fatalf("state = %q", got)
	}
}

func TestBrokenConfigNotifies(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := s.Watch(ctx); err != nil {
		t.Fatal(err)
	}
	ch := s.Subscribe(ctx, TopicConfig)
	writeFile(t, dir, ConfigFile, "typo: 1\n")
	waitFor(t, ch)
	if s.ConfigError() == "" {
		t.Fatal("no error to report")
	}
}
