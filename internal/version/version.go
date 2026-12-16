// Package version derives ketui's version from git: release tags (vX.Y.Z) and the Conventional
// Commits since the last one. Nobody sets a version by hand: `task release` tags the next one.
package version

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Semver is a release version: MAJOR.MINOR.PATCH.
type Semver struct{ Major, Minor, Patch int }

func (v Semver) String() string { return fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch) }

// Less orders versions by precedence.
func (v Semver) Less(o Semver) bool {
	if v.Major != o.Major {
		return v.Major < o.Major
	}
	if v.Minor != o.Minor {
		return v.Minor < o.Minor
	}
	return v.Patch < o.Patch
}

var tagRe = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)$`)

// ParseTag reads a release tag (v1.2.3 or 1.2.3). Pre-release and other tags are not releases.
func ParseTag(tag string) (Semver, bool) {
	m := tagRe.FindStringSubmatch(strings.TrimSpace(tag))
	if m == nil {
		return Semver{}, false
	}
	var n [3]int
	for i := range n {
		x, err := strconv.Atoi(m[i+1])
		if err != nil {
			return Semver{}, false
		}
		n[i] = x
	}
	return Semver{n[0], n[1], n[2]}, true
}

// Latest is the highest release among tags; ok is false when there is none.
func Latest(tags []string) (latest Semver, tag string, ok bool) {
	for _, t := range tags {
		if v, isRel := ParseTag(t); isRel && (!ok || latest.Less(v)) {
			latest, tag, ok = v, t, true
		}
	}
	return latest, tag, ok
}

// Bump is how far a set of commits moves the version.
type Bump int

const (
	None Bump = iota
	Patch
	Minor
	Major
)

var subjectRe = regexp.MustCompile(`^(\w+)(\([^)]*\))?(!)?:`)
var breakingRe = regexp.MustCompile(`(?m)^BREAKING[ -]CHANGE:`)

// BumpOf reads one commit message (subject and body) as a Conventional Commit: a breaking change
// (`type!:` or a `BREAKING CHANGE:` footer) is Major, `feat` Minor, anything else Patch.
func BumpOf(message string) Bump {
	subject, _, _ := strings.Cut(message, "\n")
	m := subjectRe.FindStringSubmatch(subject)
	switch {
	case (m != nil && m[3] == "!") || breakingRe.MatchString(message):
		return Major
	case m != nil && m[1] == "feat":
		return Minor
	default:
		return Patch
	}
}

// Next is the release after base given the commits since it. Before 1.0.0 a breaking change
// bumps the minor version (semver §4: 0.y.z may change anything).
func Next(base Semver, messages []string) Semver {
	b := None
	for _, m := range messages {
		b = max(b, BumpOf(m))
	}
	if base.Major == 0 && b == Major {
		b = Minor
	}
	switch b {
	case Major:
		return Semver{base.Major + 1, 0, 0}
	case Minor:
		return Semver{base.Major, base.Minor + 1, 0}
	case Patch:
		return Semver{base.Major, base.Minor, base.Patch + 1}
	}
	return base
}

// Repo is what a version is computed from.
type Repo struct {
	// Tags reachable from HEAD.
	Tags []string
	// Messages of the commits since the latest release tag (every commit when there is none).
	Messages []string
	// Short commit id of HEAD.
	Commit string
	// The working tree has uncommitted changes.
	Dirty bool
	// When a dirty build was made: two dirty builds differ, so a rebuilt binary restarts an older Backend.
	Now time.Time
}

// Describe is the version of a build of repo, as semver:
//   - 1.2.0: HEAD is the release tag v1.2.0, with a clean tree;
//   - 1.3.0-dev.4+g3c9f05f: 4 commits after v1.2.0, towards the next release 1.3.0;
//   - …+g3c9f05f.dirty.20261216T225800Z: with uncommitted changes.
func Describe(r Repo) string {
	base, _, _ := Latest(r.Tags)
	var v string
	if len(r.Messages) == 0 && hasRelease(r.Tags) {
		v = base.String()
	} else {
		v = fmt.Sprintf("%s-dev.%d", Next(base, r.Messages), len(r.Messages))
	}
	var build []string
	if r.Commit != "" && (r.Dirty || strings.Contains(v, "-")) {
		build = append(build, "g"+r.Commit)
	}
	if r.Dirty {
		build = append(build, "dirty", r.Now.UTC().Format("20060102T150405Z"))
	}
	if len(build) > 0 {
		v += "+" + strings.Join(build, ".")
	}
	return v
}

func hasRelease(tags []string) bool {
	_, _, ok := Latest(tags)
	return ok
}

// Release is the version `task release` tags: the next one after the latest release, or none
// (ok false) when HEAD already is that release.
func Release(r Repo) (Semver, bool) {
	base, _, _ := Latest(r.Tags)
	if len(r.Messages) == 0 {
		return base, false
	}
	return Next(base, r.Messages), true
}
