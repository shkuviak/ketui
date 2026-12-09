package kube

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"sigs.k8s.io/yaml"
)

// Kubeconfig discovery (technical-specs §2.3). Without --kubeconfig, the engine reads:
//  1. the files of $KUBECONFIG (kubectl's list), unless the process runs inside a kubie shell,
//     where $KUBECONFIG is kubie's one-Context temporary file;
//  2. every file matching the include globs of the kubeconfig directory (~/.kube by default):
//     kubie's `configs.include`/`configs.exclude` from <dir>/kubie.yaml when it has them,
//     otherwise kubie's defaults (config, *.yaml, *.yml, configs/*, kubie/*).
//
// Earlier files win: a Context name already loaded is skipped (with a warning). Clusters and users
// are merged per file, so two files that both name their cluster "default" (k3s, kind...) keep
// pointing at their own cluster: the later one is renamed "default@<file>".

// defaultIncludes are kubie's default `configs.include`, relative to the kubeconfig directory.
var defaultIncludes = []string{"config", "*.yml", "*.yaml", "configs/*.yml", "configs/*.yaml", "kubie/*.yml", "kubie/*.yaml"}

// kubieFile is kubie's own settings file in the kubeconfig directory: never a kubeconfig.
const kubieFile = "kubie.yaml"

// Sources says where kubeconfig is read from.
type Sources struct {
	Explicit string   // --kubeconfig: only this file
	Env      []string // $KUBECONFIG files (empty in a kubie shell)
	Dir      string   // kubeconfig directory
	Include  []string // absolute globs
	Exclude  []string // absolute globs
}

// ResolveSources computes the Sources of Options from the environment and <dir>/kubie.yaml.
func ResolveSources(o Options) Sources {
	if o.Kubeconfig != "" {
		return Sources{Explicit: absPath(o.Kubeconfig)}
	}
	s := Sources{Dir: o.KubeconfigDir}
	home, _ := os.UserHomeDir()
	if s.Dir == "" && home != "" {
		s.Dir = filepath.Join(home, ".kube")
	}
	s.Dir = absPath(expandHome(s.Dir, home))
	if os.Getenv("KUBIE_ACTIVE") == "" {
		for _, f := range filepath.SplitList(os.Getenv("KUBECONFIG")) {
			if f != "" {
				s.Env = append(s.Env, absPath(expandHome(f, home)))
			}
		}
	}
	inc, exc := readKubie(filepath.Join(s.Dir, kubieFile))
	if len(inc) == 0 {
		inc = defaultIncludes
	}
	abs := func(p string) string {
		p = expandHome(p, home)
		if !filepath.IsAbs(p) {
			p = filepath.Join(s.Dir, p)
		}
		return filepath.Clean(p)
	}
	for _, p := range inc {
		s.Include = append(s.Include, abs(p))
	}
	for _, p := range append(exc, kubieFile) {
		s.Exclude = append(s.Exclude, abs(p))
	}
	return s
}

// readKubie reads configs.include/exclude of a kubie.yaml; a missing or broken file gives nothing.
func readKubie(path string) (include, exclude []string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, nil
	}
	var k struct {
		Configs struct {
			Include []string `json:"include"`
			Exclude []string `json:"exclude"`
		} `json:"configs"`
	}
	if yaml.Unmarshal(b, &k) != nil {
		return nil, nil
	}
	return k.Configs.Include, k.Configs.Exclude
}

// Files lists the kubeconfig files to read now, highest priority first, without duplicates.
func (s Sources) Files() []string {
	if s.Explicit != "" {
		return []string{s.Explicit}
	}
	seen := map[string]bool{}
	var out []string
	add := func(f string) {
		if !seen[f] {
			seen[f] = true
			out = append(out, f)
		}
	}
	for _, f := range s.Env {
		add(f)
	}
	for _, pat := range s.Include {
		matches, _ := filepath.Glob(pat)
		sort.Strings(matches)
		for _, f := range matches {
			if st, err := os.Stat(f); err != nil || st.IsDir() || s.excluded(f) {
				continue
			}
			add(f)
		}
	}
	return out
}

func (s Sources) excluded(f string) bool {
	for _, pat := range s.Exclude {
		if ok, _ := filepath.Match(pat, f); ok {
			return true
		}
	}
	return false
}

// Matches reports whether a path is, or could become, one of the files (a new file in a watched
// directory), or is kubie.yaml.
func (s Sources) Matches(path string) bool {
	if s.Explicit != "" {
		return path == s.Explicit
	}
	for _, f := range s.Env {
		if path == f {
			return true
		}
	}
	if s.Dir != "" && path == filepath.Join(s.Dir, kubieFile) {
		return true
	}
	for _, pat := range s.Include {
		if ok, _ := filepath.Match(pat, path); ok {
			return true
		}
	}
	return false
}

// WatchDirs are the directories whose changes can change the files or their content.
func (s Sources) WatchDirs() []string {
	set := map[string]bool{}
	if s.Explicit != "" {
		set[filepath.Dir(s.Explicit)] = true
	}
	for _, f := range s.Env {
		set[filepath.Dir(f)] = true
	}
	if s.Dir != "" {
		set[s.Dir] = true
	}
	for _, pat := range s.Include {
		d := filepath.Dir(pat)
		if !strings.ContainsAny(d, "*?[") {
			set[d] = true
		}
	}
	out := make([]string, 0, len(set))
	for d := range set {
		out = append(out, d)
	}
	sort.Strings(out)
	return out
}

// Key identifies the Sources, so the launcher can tell whether a running Backend reads the
// same kubeconfig as the shell it was started from.
func (s Sources) Key() string {
	if s.Explicit != "" {
		return "file:" + s.Explicit
	}
	return "dir:" + s.Dir + " env:" + strings.Join(s.Env, string(filepath.ListSeparator))
}

// Describe is Key for humans.
func (s Sources) Describe() string {
	if s.Explicit != "" {
		return s.Explicit
	}
	d := s.Dir
	if len(s.Env) > 0 {
		d = strings.Join(s.Env, string(filepath.ListSeparator)) + " + " + d
	}
	return d
}

// loaded is a merged kubeconfig and where each Context came from.
type loaded struct {
	raw      *clientcmdapi.Config
	origin   map[string]string // Context → file
	renamed  map[string]bool   // Contexts whose cluster or user was renamed
	warnings []string
}

// loadFiles reads each file on its own (relative paths resolved against it) and merges them:
// first Context name wins, clusters and users that collide with a different definition are
// renamed "<name>@<file>".
func loadFiles(files []string) loaded {
	out := loaded{raw: clientcmdapi.NewConfig(), origin: map[string]string{}, renamed: map[string]bool{}}
	for _, f := range files {
		cfg, err := clientcmd.LoadFromFile(f)
		if err != nil {
			if !os.IsNotExist(err) {
				out.warnings = append(out.warnings, fmt.Sprintf("skipping %s: %v", f, err))
			}
			continue
		}
		if err := clientcmd.ResolveLocalPaths(cfg); err != nil {
			out.warnings = append(out.warnings, fmt.Sprintf("skipping %s: %v", f, err))
			continue
		}
		if out.raw.CurrentContext == "" && cfg.Contexts[cfg.CurrentContext] != nil {
			out.raw.CurrentContext = cfg.CurrentContext
		}
		names := make([]string, 0, len(cfg.Contexts))
		for n := range cfg.Contexts {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, n := range names {
			c := cfg.Contexts[n]
			if prev, dup := out.origin[n]; dup {
				out.warnings = append(out.warnings, fmt.Sprintf("context %q in %s ignored: already defined in %s", n, f, prev))
				continue
			}
			cc := c.DeepCopy()
			ren := false
			if cl := cfg.Clusters[c.Cluster]; cl != nil {
				cc.Cluster, ren = mergeEntry(out.raw.Clusters, c.Cluster, cl, f, func(a, b *clientcmdapi.Cluster) bool {
					return fingerprint(a) == fingerprint(b)
				})
			}
			if u := cfg.AuthInfos[c.AuthInfo]; u != nil {
				var r bool
				cc.AuthInfo, r = mergeEntry(out.raw.AuthInfos, c.AuthInfo, u, f, func(a, b *clientcmdapi.AuthInfo) bool {
					return fingerprint(a) == fingerprint(b)
				})
				ren = ren || r
			}
			cc.LocationOfOrigin = f
			out.raw.Contexts[n] = cc
			out.origin[n] = f
			if ren {
				out.renamed[n] = true
			}
		}
	}
	return out
}

// mergeEntry adds a cluster or user under its name, or under "<name>@<file>" when the name is
// taken by a different definition. It returns the name used and whether it was renamed.
func mergeEntry[T any](into map[string]*T, name string, v *T, file string, same func(a, b *T) bool) (string, bool) {
	if have, ok := into[name]; !ok {
		into[name] = v
		return name, false
	} else if same(have, v) {
		return name, false
	}
	alt := name + "@" + filepath.Base(file)
	for i := 2; ; i++ {
		have, ok := into[alt]
		if !ok {
			into[alt] = v
			return alt, true
		}
		if same(have, v) {
			return alt, true
		}
		alt = fmt.Sprintf("%s@%s#%d", name, filepath.Base(file), i)
	}
}

// fingerprint compares two clusters or users, ignoring where they were read from.
func fingerprint(v any) string {
	switch x := v.(type) {
	case *clientcmdapi.Cluster:
		c := *x
		c.LocationOfOrigin = ""
		b, _ := yaml.Marshal(c)
		return string(b)
	case *clientcmdapi.AuthInfo:
		a := *x
		a.LocationOfOrigin = ""
		b, _ := yaml.Marshal(a)
		return string(b)
	}
	return ""
}

// contextKubeconfig is a standalone kubeconfig holding one Context (current), for programs that
// KETUI runs: they see exactly the cluster and user KETUI connects with.
func contextKubeconfig(raw *clientcmdapi.Config, name string) ([]byte, error) {
	c := raw.Contexts[name]
	if c == nil {
		return nil, fmt.Errorf("%w: %s", ErrContextNotFound, name)
	}
	out := clientcmdapi.NewConfig()
	out.CurrentContext = name
	out.Contexts[name] = c.DeepCopy()
	if cl := raw.Clusters[c.Cluster]; cl != nil {
		out.Clusters[c.Cluster] = cl.DeepCopy()
	}
	if u := raw.AuthInfos[c.AuthInfo]; u != nil {
		out.AuthInfos[c.AuthInfo] = u.DeepCopy()
	}
	return clientcmd.Write(*out)
}

func expandHome(p, home string) string {
	if home != "" && (p == "~" || strings.HasPrefix(p, "~/")) {
		return filepath.Join(home, p[1:])
	}
	return p
}

func absPath(p string) string {
	if a, err := filepath.Abs(p); err == nil {
		return a
	}
	return p
}
