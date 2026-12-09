package config

import (
	"bytes"
	"fmt"
	"regexp"
	"strings"
	"text/template"
	"time"
	"unicode/utf8"

	"sigs.k8s.io/yaml"
)

// Custom commands (technical-specs §7.2): built-in presets merged with commands.yaml.

const (
	DefaultCommandTimeout = 5 * time.Minute
	MaxCommandTimeout     = time.Hour

	OutputDock  = "dock"
	OutputToast = "toast"
)

// CommandKind is one kind a command applies to (case-insensitive match on group and kind).
type CommandKind struct {
	Group string
	Kind  string
}

// Command is one validated command, ready to run.
type Command struct {
	ID          string
	Label       string
	Description string
	Key         string
	Kinds       []CommandKind // empty = every kind
	Command     string
	Args        []string
	Env         map[string]string
	Mutating    bool
	Confirm     bool
	Output      string
	Timeout     time.Duration
	Builtin     bool

	args []*template.Template
	env  map[string]*template.Template
}

// AppliesTo reports whether the command applies to a kind.
func (c *Command) AppliesTo(group, kind string) bool {
	if len(c.Kinds) == 0 {
		return true
	}
	for _, k := range c.Kinds {
		if strings.EqualFold(k.Group, group) && strings.EqualFold(k.Kind, kind) {
			return true
		}
	}
	return false
}

// CommandVars are the values available to argument and env templates.
type CommandVars struct {
	Name       string
	Namespace  string
	Context    string
	Kind       string // "Kustomization"
	Group      string // "kustomize.toolkit.fluxcd.io"
	Version    string // "v1"
	APIVersion string // "apps/v1", or "v1" for core kinds (derived from Group and Version when empty)
	Resource   string // "kustomizations" (empty if discovery failed)
	Kubeconfig string // the kubeconfig file KETUI uses ("" = default loading rules)
	FluxKind   string // last word of the flux CLI noun: kustomization, helmrelease, git, helm, oci…
}

// Render renders the command's arguments and extra environment for one resource.
func (c *Command) Render(v CommandVars) (args []string, env []string, err error) {
	if v.FluxKind == "" {
		v.FluxKind = FluxNoun(v.Group, v.Kind)
	}
	if v.APIVersion == "" {
		v.APIVersion = APIVersion(v.Group, v.Version)
	}
	for i, t := range c.args {
		var b bytes.Buffer
		if err := t.Execute(&b, v); err != nil {
			return nil, nil, fmt.Errorf("argument %d: %w", i+1, err)
		}
		// An argument that renders empty is left out ("{{if .Namespace}}--namespace={{.Namespace}}{{end}}"
		// for cluster-scoped kinds); a literal "" still passes an empty argument.
		if b.Len() == 0 && c.Args[i] != "" {
			continue
		}
		args = append(args, b.String())
	}
	for k, t := range c.env {
		var b bytes.Buffer
		if err := t.Execute(&b, v); err != nil {
			return nil, nil, fmt.Errorf("env %s: %w", k, err)
		}
		env = append(env, k+"="+b.String())
	}
	return args, env, nil
}

// ---------- commands.yaml ----------

type commandsFile struct {
	Commands []fileCommand `json:"commands"`
}

type fileCommand struct {
	ID          string            `json:"id"`
	Label       string            `json:"label,omitempty"`
	Description string            `json:"description,omitempty"`
	Key         string            `json:"key,omitempty"`
	Kinds       []string          `json:"kinds,omitempty"`
	Command     string            `json:"command,omitempty"`
	Args        []string          `json:"args,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Mutating    *bool             `json:"mutating,omitempty"`
	Confirm     *bool             `json:"confirm,omitempty"`
	Output      string            `json:"output,omitempty"`
	Timeout     string            `json:"timeout,omitempty"`
	Enabled     *bool             `json:"enabled,omitempty"`
}

var (
	commandIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	envNameRe   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// parseCommands reads commands.yaml and merges it over the built-in presets:
//   - an entry whose id is a built-in id and has no `command` patches that preset (label,
//     description, key, confirm, mutating, output, timeout, enabled);
//   - an entry with a `command` defines a command, replacing a built-in one with the same id;
//   - `enabled: false` removes the command.
func parseCommands(data []byte, builtins []fileCommand) ([]*Command, error) {
	var f commandsFile
	if len(bytes.TrimSpace(data)) > 0 {
		if err := yaml.UnmarshalStrict(data, &f); err != nil {
			return nil, err
		}
	}
	byID := map[string]int{}
	merged := make([]fileCommand, 0, len(builtins)+len(f.Commands))
	isBuiltin := map[string]bool{}
	for _, b := range builtins {
		byID[b.ID] = len(merged)
		merged = append(merged, b)
		isBuiltin[b.ID] = true
	}
	seen := map[string]bool{}
	for i, u := range f.Commands {
		where := fmt.Sprintf("commands[%d]", i)
		if u.ID != "" {
			where += " (" + u.ID + ")"
		}
		if !commandIDRe.MatchString(u.ID) {
			return nil, fmt.Errorf("%s: id must match %s", where, commandIDRe)
		}
		if seen[u.ID] {
			return nil, fmt.Errorf("%s: duplicate id", where)
		}
		seen[u.ID] = true
		j, exists := byID[u.ID]
		switch {
		case u.Command == "" && exists && isBuiltin[u.ID]:
			if len(u.Kinds) > 0 || len(u.Args) > 0 || len(u.Env) > 0 {
				return nil, fmt.Errorf("%s: kinds, args and env need a command (patching a built-in command only changes label, description, key, confirm, mutating, output, timeout, enabled)", where)
			}
			merged[j] = patchCommand(merged[j], u)
		case u.Command == "" && u.Enabled != nil && !*u.Enabled:
			// Disabling an unknown id is harmless (a preset that no longer exists).
		case u.Command == "":
			return nil, fmt.Errorf("%s: command is required", where)
		case exists:
			merged[j] = u
			delete(isBuiltin, u.ID) // replaced: now the user's command
		default:
			byID[u.ID] = len(merged)
			merged = append(merged, u)
		}
	}
	var out []*Command
	for _, fc := range merged {
		if fc.Enabled != nil && !*fc.Enabled {
			continue
		}
		c, err := compileCommand(fc)
		if err != nil {
			return nil, fmt.Errorf("commands (%s): %w", fc.ID, err)
		}
		c.Builtin = isBuiltin[fc.ID]
		out = append(out, c)
	}
	if err := checkKeys(out); err != nil {
		return nil, err
	}
	return out, nil
}

func patchCommand(b, u fileCommand) fileCommand {
	if u.Label != "" {
		b.Label = u.Label
	}
	if u.Description != "" {
		b.Description = u.Description
	}
	if u.Key != "" {
		b.Key = u.Key
	}
	if u.Confirm != nil {
		b.Confirm = u.Confirm
	}
	if u.Mutating != nil {
		b.Mutating = u.Mutating
	}
	if u.Output != "" {
		b.Output = u.Output
	}
	if u.Timeout != "" {
		b.Timeout = u.Timeout
	}
	if u.Enabled != nil {
		b.Enabled = u.Enabled
	}
	return b
}

// sample is used to check templates when loading: an unknown field fails here, not at run time.
var sampleVars = CommandVars{Name: "n", Namespace: "ns", Context: "c", Kind: "K", Group: "g", Version: "v1", APIVersion: "g/v1", Resource: "ks", FluxKind: "k"}

// APIVersion joins a group and a version the way manifests write it ("apps/v1", "v1").
func APIVersion(group, version string) string {
	if group == "" {
		return version
	}
	return group + "/" + version
}

func compileCommand(fc fileCommand) (*Command, error) {
	c := &Command{
		ID: fc.ID, Label: strings.TrimSpace(fc.Label), Description: strings.TrimSpace(fc.Description), Key: fc.Key,
		Command: strings.TrimSpace(fc.Command), Args: fc.Args, Env: fc.Env,
		Mutating: fc.Mutating == nil || *fc.Mutating, // safe default: Protected-Context rules apply
		Confirm:  fc.Confirm != nil && *fc.Confirm,
		Output:   fc.Output, Timeout: DefaultCommandTimeout,
	}
	if c.Label == "" {
		c.Label = c.ID
	}
	if c.Command == "" {
		return nil, fmt.Errorf("command is required")
	}
	if strings.ContainsAny(c.Command, "\n\x00") {
		return nil, fmt.Errorf("command: invalid characters")
	}
	if c.Key != "" && (utf8.RuneCountInString(c.Key) != 1 || strings.TrimSpace(c.Key) == "") {
		return nil, fmt.Errorf("key must be a single character, got %q", c.Key)
	}
	switch c.Output {
	case "":
		c.Output = OutputDock
	case OutputDock, OutputToast:
	default:
		return nil, fmt.Errorf("output must be %q or %q, got %q", OutputDock, OutputToast, c.Output)
	}
	if fc.Timeout != "" {
		d, err := time.ParseDuration(fc.Timeout)
		if err != nil {
			return nil, fmt.Errorf("timeout: %w", err)
		}
		if d < time.Second || d > MaxCommandTimeout {
			return nil, fmt.Errorf("timeout must be between 1s and %s", MaxCommandTimeout)
		}
		c.Timeout = d
	}
	for _, k := range fc.Kinds {
		k = strings.TrimSpace(k)
		if k == "*" {
			c.Kinds = nil
			break
		}
		kind, group, _ := strings.Cut(k, ".")
		if kind == "" {
			return nil, fmt.Errorf("kinds: %q is not Kind or Kind.group", k)
		}
		c.Kinds = append(c.Kinds, CommandKind{Group: group, Kind: kind})
	}
	if len(fc.Kinds) == 0 {
		return nil, fmt.Errorf(`kinds is required (use ["*"] for every kind)`)
	}
	for i, a := range fc.Args {
		t, err := template.New("arg").Option("missingkey=error").Parse(a)
		if err != nil {
			return nil, fmt.Errorf("args[%d]: %w", i, err)
		}
		if err := t.Execute(new(bytes.Buffer), sampleVars); err != nil {
			return nil, fmt.Errorf("args[%d]: %w", i, err)
		}
		c.args = append(c.args, t)
	}
	if len(fc.Env) > 0 {
		c.env = map[string]*template.Template{}
	}
	for k, v := range fc.Env {
		if !envNameRe.MatchString(k) {
			return nil, fmt.Errorf("env: invalid name %q", k)
		}
		t, err := template.New("env").Option("missingkey=error").Parse(v)
		if err != nil {
			return nil, fmt.Errorf("env %s: %w", k, err)
		}
		if err := t.Execute(new(bytes.Buffer), sampleVars); err != nil {
			return nil, fmt.Errorf("env %s: %w", k, err)
		}
		c.env[k] = t
	}
	return c, nil
}

// checkKeys resolves two commands with the same key on a common kind (the run menu would be
// ambiguous): a user command takes the key from a built-in one (which keeps no key); two user
// commands are an error.
func checkKeys(cmds []*Command) error {
	for i, a := range cmds {
		for _, b := range cmds[i+1:] {
			if a.Key == "" || b.Key != a.Key || !kindsOverlap(a.Kinds, b.Kinds) {
				continue
			}
			switch {
			case a.Builtin && !b.Builtin:
				a.Key = ""
			case b.Builtin && !a.Builtin:
				b.Key = ""
			default:
				return fmt.Errorf("commands %s and %s both use key %q on the same kind", a.ID, b.ID, a.Key)
			}
		}
	}
	return nil
}

func kindsOverlap(a, b []CommandKind) bool {
	if len(a) == 0 || len(b) == 0 {
		return true
	}
	for _, x := range a {
		for _, y := range b {
			if strings.EqualFold(x.Group, y.Group) && strings.EqualFold(x.Kind, y.Kind) {
				return true
			}
		}
	}
	return false
}

// ---------- built-in Flux presets ----------

type fluxKind struct {
	group, kind string
	family      string // "" | "source" | "image": the words before the noun on the flux CLI
	noun        string
}

var fluxKinds = []fluxKind{
	{"kustomize.toolkit.fluxcd.io", "Kustomization", "", "kustomization"},
	{"helm.toolkit.fluxcd.io", "HelmRelease", "", "helmrelease"},
	{"source.toolkit.fluxcd.io", "GitRepository", "source", "git"},
	{"source.toolkit.fluxcd.io", "HelmRepository", "source", "helm"},
	{"source.toolkit.fluxcd.io", "OCIRepository", "source", "oci"},
	{"source.toolkit.fluxcd.io", "Bucket", "source", "bucket"},
	{"source.toolkit.fluxcd.io", "HelmChart", "source", "chart"},
	{"image.toolkit.fluxcd.io", "ImageRepository", "image", "repository"},
	{"image.toolkit.fluxcd.io", "ImageUpdateAutomation", "image", "update"},
}

// FluxNoun returns the last word of the flux CLI noun for a Flux kind ("" for other kinds).
func FluxNoun(group, kind string) string {
	for _, f := range fluxKinds {
		if strings.EqualFold(f.group, group) && strings.EqualFold(f.kind, kind) {
			return f.noun
		}
	}
	return ""
}

// BuiltinCommands returns the built-in presets as commands.yaml entries: flux reconcile, suspend
// and resume for each Flux family (`flux <verb> [source|image] <noun> <name> -n <ns> --context <ctx>`).
func BuiltinCommands() []fileCommand {
	verbs := []struct{ verb, label, key, desc string }{
		{"reconcile", "Reconcile", "r", "Trigger a reconciliation now"},
		{"suspend", "Suspend", "s", "Suspend reconciliation"},
		{"resume", "Resume", "u", "Resume reconciliation (and wait for it)"},
	}
	families := []struct{ id, prefix string }{{"", ""}, {"-source", "source"}, {"-image", "image"}}
	var out []fileCommand
	for _, fam := range families {
		var kinds []string
		for _, k := range fluxKinds {
			if k.family == fam.prefix {
				kinds = append(kinds, k.kind+"."+k.group)
			}
		}
		for _, v := range verbs {
			args := []string{v.verb}
			if fam.prefix != "" {
				args = append(args, fam.prefix)
			}
			args = append(args, "{{.FluxKind}}", "{{.Name}}", "-n", "{{.Namespace}}", "--context", "{{.Context}}")
			if v.verb == "reconcile" && fam.prefix == "" {
				args = append(args, "--with-source")
			}
			out = append(out, fileCommand{
				ID: "flux-" + v.verb + fam.id, Label: v.label, Description: v.desc, Key: v.key,
				Kinds: kinds, Command: "flux", Args: args, // mutating (the default), no extra confirm
			})
		}
	}

	// Read-only inspection, and HelmRelease recovery.
	no, yes := false, true
	var allFlux []string
	for _, k := range fluxKinds {
		allFlux = append(allFlux, k.kind+"."+k.group)
	}
	const helmRelease = "HelmRelease.helm.toolkit.fluxcd.io"
	target := []string{"-n", "{{.Namespace}}", "--context", "{{.Context}}"}
	out = append(out,
		fileCommand{
			ID: "flux-tree", Label: "Tree", Description: "The resources this Kustomization manages", Key: "t",
			Kinds: []string{"Kustomization.kustomize.toolkit.fluxcd.io"}, Command: "flux",
			Args: append([]string{"tree", "kustomization", "{{.Name}}"}, target...), Mutating: &no,
		},
		fileCommand{
			ID: "flux-events", Label: "Events", Description: "Flux events for this object", Key: "e",
			Kinds: allFlux, Command: "flux",
			Args: append([]string{"events", "--for", "{{.Kind}}/{{.Name}}"}, target...), Mutating: &no,
		},
		fileCommand{
			ID: "flux-logs", Label: "Controller logs", Description: "Flux controller logs about this object", Key: "l",
			Kinds: allFlux, Command: "flux",
			Args: append([]string{"logs", "--kind", "{{.Kind}}", "--name", "{{.Name}}"}, target...), Mutating: &no,
		},
		fileCommand{
			ID: "flux-trace", Label: "Trace (managed by)", Description: "Which Flux objects manage this resource, up to its source", Key: "m",
			Kinds: []string{"*"}, Command: "flux",
			Args: []string{"trace", "{{.Name}}", "--kind", "{{.Kind}}", "--api-version", "{{.APIVersion}}",
				"{{if .Namespace}}--namespace={{.Namespace}}{{end}}", "--context", "{{.Context}}"},
			Mutating: &no,
		},
		fileCommand{
			ID: "flux-reconcile-force", Label: "Reconcile (force upgrade)", Description: "Upgrade the Helm release even if nothing changed", Key: "f",
			Kinds: []string{helmRelease}, Command: "flux",
			Args: append([]string{"reconcile", "helmrelease", "{{.Name}}"}, append(target, "--force")...), Mutating: &yes,
		},
		fileCommand{
			ID: "flux-reconcile-reset", Label: "Reconcile (reset retries)", Description: "Clear the failure count of a failed install or upgrade, then retry (flux 2.3+)", Key: "x",
			Kinds: []string{helmRelease}, Command: "flux",
			Args: append([]string{"reconcile", "helmrelease", "{{.Name}}"}, append(target, "--reset")...), Mutating: &yes,
		},
	)
	return out
}
