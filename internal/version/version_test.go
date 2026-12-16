package version

import (
	"testing"
	"time"
)

func TestBumpOf(t *testing.T) {
	cases := map[string]Bump{
		"feat: logs since":                         Minor,
		"feat(web): copy view as Markdown":         Minor,
		"fix(backend): nil deref":                  Patch,
		"refactor(web): one module per action":     Patch,
		"docs: readme":                             Patch,
		"not conventional at all":                  Patch,
		"feat!: drop protocol 1":                   Major,
		"fix(api)!: rename field":                  Major,
		"refactor: x\n\nBREAKING CHANGE: new file": Major,
		"feat: y\n\nBREAKING-CHANGE: z":            Major,
		"fix: mention BREAKING CHANGE: in prose":   Patch,
	}
	for msg, want := range cases {
		if got := BumpOf(msg); got != want {
			t.Errorf("BumpOf(%q) = %d, want %d", msg, got, want)
		}
	}
}

func TestNext(t *testing.T) {
	v := func(a, b, c int) Semver { return Semver{a, b, c} }
	cases := []struct {
		base Semver
		msgs []string
		want Semver
	}{
		{v(1, 2, 3), nil, v(1, 2, 3)},
		{v(1, 2, 3), []string{"fix: a", "docs: b"}, v(1, 2, 4)},
		{v(1, 2, 3), []string{"fix: a", "feat: b"}, v(1, 3, 0)},
		{v(1, 2, 3), []string{"feat!: a"}, v(2, 0, 0)},
		// Before 1.0.0 a breaking change is a minor bump.
		{v(0, 4, 1), []string{"feat!: a"}, v(0, 5, 0)},
		{v(0, 0, 0), []string{"feat: first"}, v(0, 1, 0)},
	}
	for _, c := range cases {
		if got := Next(c.base, c.msgs); got != c.want {
			t.Errorf("Next(%v, %q) = %v, want %v", c.base, c.msgs, got, c.want)
		}
	}
}

func TestLatest(t *testing.T) {
	got, tag, ok := Latest([]string{"v0.9.0", "v0.10.0", "v1.0.0-rc.1", "desktop", "0.10.1", "backup/x"})
	if !ok || got != (Semver{0, 10, 1}) || tag != "0.10.1" {
		t.Errorf("Latest = %v %q %v", got, tag, ok)
	}
	if _, _, ok := Latest([]string{"backup/pre-concise"}); ok {
		t.Error("no release tag: want ok false")
	}
}

func TestDescribe(t *testing.T) {
	now := time.Date(2026, 12, 16, 22, 58, 0, 0, time.UTC)
	cases := []struct {
		name string
		repo Repo
		want string
	}{
		{"release", Repo{Tags: []string{"v1.2.0"}, Commit: "3c9f05f"}, "1.2.0"},
		{"after a release", Repo{Tags: []string{"v1.2.0"}, Messages: []string{"fix: a", "feat: b", "docs: c", "test: d"}, Commit: "3c9f05f"}, "1.3.0-dev.4+g3c9f05f"},
		{"no release yet", Repo{Messages: []string{"feat: first", "fix: second"}, Commit: "abc1234"}, "0.1.0-dev.2+gabc1234"},
		{"dirty", Repo{Tags: []string{"v1.2.0"}, Messages: []string{"fix: a"}, Commit: "3c9f05f", Dirty: true, Now: now}, "1.2.1-dev.1+g3c9f05f.dirty.20261216T225800Z"},
		{"dirty release", Repo{Tags: []string{"v1.2.0"}, Commit: "3c9f05f", Dirty: true, Now: now}, "1.2.0+g3c9f05f.dirty.20261216T225800Z"},
	}
	for _, c := range cases {
		if got := Describe(c.repo); got != c.want {
			t.Errorf("%s: Describe = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestRelease(t *testing.T) {
	if v, ok := Release(Repo{Tags: []string{"v0.3.0"}, Messages: []string{"feat: x"}}); !ok || v != (Semver{0, 4, 0}) {
		t.Errorf("Release = %v %v, want 0.4.0", v, ok)
	}
	if _, ok := Release(Repo{Tags: []string{"v0.3.0"}}); ok {
		t.Error("HEAD is the release: want ok false")
	}
}
