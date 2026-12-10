package kube

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"k8s.io/client-go/tools/clientcmd"
)

// kc is a one-Context kubeconfig.
func kc(ctx, cluster, server, user, token string) string {
	return `apiVersion: v1
kind: Config
current-context: ` + ctx + `
clusters:
- name: ` + cluster + `
  cluster: {server: "` + server + `"}
users:
- name: ` + user + `
  user: {token: "` + token + `"}
contexts:
- name: ` + ctx + `
  context: {cluster: ` + cluster + `, user: ` + user + `}
`
}

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func noKubeEnv(t *testing.T) {
	t.Setenv("KUBECONFIG", "")
	t.Setenv("KUBIE_ACTIVE", "")
}

func TestDiscoveryMergesPerFile(t *testing.T) {
	noKubeEnv(t)
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "config"), kc("prod", "default", "https://prod:6443", "default", "p"))
	// k3s-style file: same cluster and user names, other server and token.
	writeFile(t, filepath.Join(dir, "k3s.yaml"), kc("lab", "default", "https://lab:6443", "default", "l"))
	writeFile(t, filepath.Join(dir, "configs", "kind.yml"), kc("kind", "kind", "https://127.0.0.1:1", "kind", "k"))
	// A Context name already loaded from an earlier file is ignored.
	writeFile(t, filepath.Join(dir, "zz-dup.yaml"), kc("prod", "other", "https://evil:6443", "other", "e"))
	writeFile(t, filepath.Join(dir, "kubie.yaml"), "prompt: {disable: true}\n")
	writeFile(t, filepath.Join(dir, "notes.txt"), "not a kubeconfig")
	writeFile(t, filepath.Join(dir, "broken.yaml"), "{{{")

	s := ResolveSources(Options{KubeconfigDir: dir})
	files := s.Files()
	for i, f := range files {
		if rel, err := filepath.Rel(dir, f); err == nil {
			files[i] = filepath.ToSlash(rel)
		}
	}
	if want := []string{"config", "broken.yaml", "k3s.yaml", "zz-dup.yaml", "configs/kind.yml"}; !slices.Equal(files, want) {
		t.Fatalf("files %v, want %v", files, want)
	}

	l := loadFiles(s.Files())
	if got := sortedKeys(l.raw.Contexts); !slices.Equal(got, []string{"kind", "lab", "prod"}) {
		t.Fatalf("contexts %v", got)
	}
	if l.raw.CurrentContext != "prod" {
		t.Fatalf("current %q", l.raw.CurrentContext)
	}
	for ctx, server := range map[string]string{"prod": "https://prod:6443", "lab": "https://lab:6443", "kind": "https://127.0.0.1:1"} {
		c := l.raw.Contexts[ctx]
		if got := l.raw.Clusters[c.Cluster].Server; got != server {
			t.Errorf("%s: server %q, want %q", ctx, got, server)
		}
	}
	lab := l.raw.Contexts["lab"]
	if lab.Cluster != "default@k3s.yaml" || lab.AuthInfo != "default@k3s.yaml" || l.raw.AuthInfos[lab.AuthInfo].Token != "l" || !l.renamed["lab"] {
		t.Fatalf("lab %+v renamed %v", lab, l.renamed)
	}
	if l.origin["prod"] != filepath.Join(dir, "config") || l.renamed["prod"] {
		t.Fatalf("prod origin %q", l.origin["prod"])
	}
	joined := strings.Join(l.warnings, "\n")
	if !strings.Contains(joined, `context "prod" in `+filepath.Join(dir, "zz-dup.yaml")) || !strings.Contains(joined, "broken.yaml") {
		t.Fatalf("warnings %v", l.warnings)
	}

	// Programs get a standalone kubeconfig of one Context.
	b, err := contextKubeconfig(l.raw, "lab")
	if err != nil {
		t.Fatal(err)
	}
	one, err := clientcmd.Load(b)
	if err != nil {
		t.Fatal(err)
	}
	if one.CurrentContext != "lab" || len(one.Contexts) != 1 || one.Clusters[one.Contexts["lab"].Cluster].Server != "https://lab:6443" {
		t.Fatalf("one-context kubeconfig %+v", one)
	}
}

func TestDiscoveryKubieIncludesAndEnv(t *testing.T) {
	noKubeEnv(t)
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "config"), kc("home", "c", "https://home", "u", "h"))
	writeFile(t, filepath.Join(dir, "clusters", "a.yaml"), kc("a", "c", "https://a", "u", "a"))
	writeFile(t, filepath.Join(dir, "clusters", "skip.yaml"), kc("skip", "c", "https://skip", "u", "s"))
	writeFile(t, filepath.Join(dir, "kubie.yaml"), "configs:\n  include:\n    - clusters/*.yaml\n  exclude:\n    - clusters/skip.yaml\n")
	other := filepath.Join(t.TempDir(), "env.yaml")
	writeFile(t, other, kc("a", "c", "https://from-env", "u", "e"))

	s := ResolveSources(Options{KubeconfigDir: dir})
	if got := sortedKeys(loadFiles(s.Files()).raw.Contexts); !slices.Equal(got, []string{"a"}) {
		t.Fatalf("kubie includes: contexts %v", got)
	}

	// $KUBECONFIG files come first and win.
	t.Setenv("KUBECONFIG", other)
	s = ResolveSources(Options{KubeconfigDir: dir})
	raw := loadFiles(s.Files()).raw
	if got := raw.Clusters[raw.Contexts["a"].Cluster].Server; got != "https://from-env" {
		t.Fatalf("server %q", got)
	}
	// In a kubie shell, $KUBECONFIG is kubie's temporary one-Context file: ignored.
	t.Setenv("KUBIE_ACTIVE", "1")
	if s2 := ResolveSources(Options{KubeconfigDir: dir}); len(s2.Env) != 0 || s2.Key() == s.Key() {
		t.Fatalf("kubie shell sources %+v", s2)
	}

	// --kubeconfig reads only that file.
	s = ResolveSources(Options{Kubeconfig: other, KubeconfigDir: dir})
	if f := s.Files(); len(f) != 1 || f[0] != other {
		t.Fatalf("explicit files %v", f)
	}
}

func TestManagerPicksUpNewKubeconfigFile(t *testing.T) {
	noKubeEnv(t)
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "config"), kc("one", "c", "https://one", "u", "1"))
	m, err := newManager(Options{KubeconfigDir: dir}, deps{})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	names := func() []string {
		var out []string
		for _, c := range m.Contexts() {
			out = append(out, c.Name)
		}
		return out
	}
	if got := names(); !slices.Equal(got, []string{"one"}) {
		t.Fatalf("contexts %v", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ch := m.SubscribeContexts(ctx)
	writeFile(t, filepath.Join(dir, "two.yaml"), kc("two", "c", "https://two", "u", "2"))
	for {
		select {
		case <-ch:
			if got := names(); slices.Equal(got, []string{"one", "two"}) {
				return
			}
		case <-ctx.Done():
			t.Fatalf("new file not picked up: %v", names())
		}
	}
}
