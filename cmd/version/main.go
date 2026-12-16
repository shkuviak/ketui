// Command version prints ketui's version, derived from git (see internal/version):
//
//	go run ./cmd/version            # this build: 1.2.0, 1.3.0-dev.4+g3c9f05f, …
//	go run ./cmd/version -release   # the next release to tag (task release), from the Conventional Commits since the last one
//
// Outside a git checkout it prints "dev".
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"ketui/internal/version"
)

func main() {
	release := flag.Bool("release", false, "print the next release version (X.Y.Z); fail when HEAD already is the latest release")
	flag.Parse()

	repo, err := read()
	if err != nil {
		if *release {
			fmt.Fprintln(os.Stderr, "version:", err)
			os.Exit(1)
		}
		fmt.Println("dev")
		return
	}
	if *release {
		v, ok := version.Release(repo)
		if !ok {
			fmt.Fprintf(os.Stderr, "version: HEAD already is release %s; nothing to release\n", v)
			os.Exit(1)
		}
		fmt.Println(v)
		return
	}
	fmt.Println(version.Describe(repo))
}

func git(args ...string) (string, error) {
	out, err := exec.Command("git", args...).Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), strings.TrimSpace(string(ee.Stderr)))
		}
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

func read() (version.Repo, error) {
	commit, err := git("rev-parse", "--short=7", "HEAD")
	if err != nil {
		return version.Repo{}, err
	}
	tagList, err := git("tag", "--merged", "HEAD")
	if err != nil {
		return version.Repo{}, err
	}
	tags := strings.Fields(tagList)
	rng := []string{"HEAD"}
	if _, tag, ok := version.Latest(tags); ok {
		rng = []string{tag + "..HEAD"}
	}
	log, err := git(append([]string{"log", "--format=%B%x1e"}, rng...)...)
	if err != nil {
		return version.Repo{}, err
	}
	var messages []string
	for _, m := range strings.Split(log, "\x1e") {
		if m = strings.TrimSpace(m); m != "" {
			messages = append(messages, m)
		}
	}
	// Untracked files don't count: only changes to tracked files make a build differ from its commit.
	status, err := git("status", "--porcelain", "--untracked-files=no")
	if err != nil {
		return version.Repo{}, err
	}
	return version.Repo{Tags: tags, Messages: messages, Commit: commit, Dirty: status != "", Now: time.Now()}, nil
}
