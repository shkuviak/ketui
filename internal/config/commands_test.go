package config

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func cmdByID(cmds []*Command, id string) *Command {
	for _, c := range cmds {
		if c.ID == id {
			return c
		}
	}
	return nil
}

func TestBuiltinFluxCommands(t *testing.T) {
	cmds, err := parseCommands(nil, BuiltinCommands())
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		id, group, kind string
		want            string
	}{
		{"flux-reconcile", "kustomize.toolkit.fluxcd.io", "Kustomization", "reconcile kustomization apps -n flux-system --context dev --with-source"},
		{"flux-suspend", "helm.toolkit.fluxcd.io", "HelmRelease", "suspend helmrelease apps -n flux-system --context dev"},
		{"flux-resume-source", "source.toolkit.fluxcd.io", "GitRepository", "resume source git apps -n flux-system --context dev"},
		{"flux-reconcile-source", "source.toolkit.fluxcd.io", "OCIRepository", "reconcile source oci apps -n flux-system --context dev"},
		{"flux-suspend-image", "image.toolkit.fluxcd.io", "ImageUpdateAutomation", "suspend image update apps -n flux-system --context dev"},
		{"flux-reconcile-force", "helm.toolkit.fluxcd.io", "HelmRelease", "reconcile helmrelease apps -n flux-system --context dev --force"},
		{"flux-reconcile-reset", "helm.toolkit.fluxcd.io", "HelmRelease", "reconcile helmrelease apps -n flux-system --context dev --reset"},
	}
	for _, tc := range cases {
		c := cmdByID(cmds, tc.id)
		if c == nil {
			t.Fatalf("%s missing", tc.id)
		}
		if !c.Builtin || !c.Mutating || c.Command != "flux" || c.Output != OutputDock || c.Timeout != DefaultCommandTimeout {
			t.Fatalf("%s: %+v", tc.id, c)
		}
		if !c.AppliesTo(tc.group, tc.kind) || !c.AppliesTo(strings.ToUpper(tc.group), strings.ToLower(tc.kind)) {
			t.Fatalf("%s should apply to %s", tc.id, tc.kind)
		}
		args, _, err := c.Render(CommandVars{Name: "apps", Namespace: "flux-system", Context: "dev", Group: tc.group, Kind: tc.kind})
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(args, " "); got != tc.want {
			t.Fatalf("%s: %q, want %q", tc.id, got, tc.want)
		}
	}
	// Read-only inspection commands.
	inspect := []struct {
		id, group, kind, ns string
		want                string
	}{
		{"flux-tree", "kustomize.toolkit.fluxcd.io", "Kustomization", "flux-system", "tree kustomization apps -n flux-system --context dev"},
		{"flux-events", "source.toolkit.fluxcd.io", "GitRepository", "flux-system", "events --for GitRepository/apps -n flux-system --context dev"},
		{"flux-logs", "helm.toolkit.fluxcd.io", "HelmRelease", "flux-system", "logs --kind HelmRelease --name apps -n flux-system --context dev"},
		{"flux-trace", "apps", "Deployment", "payments", "trace apps --kind Deployment --api-version apps/v1 --namespace=payments --context dev"},
		// Cluster-scoped, core group: no namespace argument at all, api-version without a group.
		{"flux-trace", "", "Node", "", "trace apps --kind Node --api-version v1 --context dev"},
	}
	for _, tc := range inspect {
		c := cmdByID(cmds, tc.id)
		if c == nil || c.Mutating || !c.Builtin {
			t.Fatalf("%s: %+v", tc.id, c)
		}
		if !c.AppliesTo(tc.group, tc.kind) {
			t.Fatalf("%s should apply to %s", tc.id, tc.kind)
		}
		args, _, err := c.Render(CommandVars{Name: "apps", Namespace: tc.ns, Context: "dev", Group: tc.group, Kind: tc.kind, Version: "v1"})
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(args, " "); got != tc.want {
			t.Fatalf("%s: %q, want %q", tc.id, got, tc.want)
		}
	}
	if cmdByID(cmds, "flux-tree").AppliesTo("helm.toolkit.fluxcd.io", "HelmRelease") || cmdByID(cmds, "flux-reconcile-force").AppliesTo("kustomize.toolkit.fluxcd.io", "Kustomization") {
		t.Fatal("tree is for Kustomizations, force/reset for HelmReleases")
	}
	if cmdByID(cmds, "flux-reconcile").AppliesTo("source.toolkit.fluxcd.io", "GitRepository") {
		t.Fatal("kustomization reconcile must not apply to sources")
	}
	if cmdByID(cmds, "flux-reconcile").AppliesTo("", "Pod") {
		t.Fatal("flux commands must not apply to pods")
	}
}

func TestParseCommandsMerge(t *testing.T) {
	yaml := `
commands:
  - id: flux-reconcile
    key: R
    confirm: true
  - id: flux-suspend
    enabled: false
  - id: flux-resume
    command: /usr/local/bin/flux2
    kinds: [Kustomization.kustomize.toolkit.fluxcd.io]
    args: [resume, ks, "{{.Name}}"]
  - id: stern
    label: Tail with stern
    key: t
    kinds: ["*"]
    command: stern
    args: ["{{.Name}}", -n, "{{.Namespace}}"]
    mutating: false
    output: toast
    timeout: 30s
`
	cmds, err := parseCommands([]byte(yaml), BuiltinCommands())
	if err != nil {
		t.Fatal(err)
	}
	r := cmdByID(cmds, "flux-reconcile")
	if r.Key != "R" || !r.Confirm || !r.Builtin || r.Label != "Reconcile" || r.Command != "flux" {
		t.Fatalf("patched built-in: %+v", r)
	}
	if cmdByID(cmds, "flux-suspend") != nil {
		t.Fatal("disabled built-in still listed")
	}
	res := cmdByID(cmds, "flux-resume")
	if res.Builtin || res.Command != "/usr/local/bin/flux2" || res.Label != "flux-resume" || !res.Mutating {
		t.Fatalf("replaced built-in: %+v", res)
	}
	s := cmdByID(cmds, "stern")
	if s.Mutating || s.Output != OutputToast || s.Timeout != 30*time.Second || len(s.Kinds) != 0 || !s.AppliesTo("anything", "Whatever") {
		t.Fatalf("stern: %+v", s)
	}
	// User commands come after the built-ins, in file order.
	ids := make([]string, len(cmds))
	for i, c := range cmds {
		ids[i] = c.ID
	}
	if ids[len(ids)-1] != "stern" || !slices.Contains(ids, "flux-reconcile-source") {
		t.Fatalf("order: %v", ids)
	}
}

func TestRenderEmptyArguments(t *testing.T) {
	cmds, err := parseCommands([]byte(`commands: [{id: a, command: x, kinds: ["*"], args: ["{{if .Namespace}}-n={{.Namespace}}{{end}}", "", "{{.Name}}"]}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	args, _, err := cmds[0].Render(CommandVars{Name: "n1"})
	if err != nil {
		t.Fatal(err)
	}
	// The conditional renders empty and is dropped; the literal "" stays.
	if len(args) != 2 || args[0] != "" || args[1] != "n1" {
		t.Fatalf("%q", args)
	}
}

func TestParseCommandsErrors(t *testing.T) {
	cases := map[string]string{
		"bad id":           "commands: [{id: 'Bad Id', command: x, kinds: [Pod]}]",
		"duplicate id":     "commands: [{id: a, command: x, kinds: [Pod]}, {id: a, command: y, kinds: [Pod]}]",
		"no command":       "commands: [{id: a, kinds: [Pod]}]",
		"no kinds":         "commands: [{id: a, command: x}]",
		"long key":         "commands: [{id: a, command: x, kinds: [Pod], key: ab}]",
		"bad output":       "commands: [{id: a, command: x, kinds: [Pod], output: popup}]",
		"bad timeout":      "commands: [{id: a, command: x, kinds: [Pod], timeout: 2h}]",
		"unknown variable": "commands: [{id: a, command: x, kinds: [Pod], args: ['{{.Nmae}}']}]",
		"bad template":     "commands: [{id: a, command: x, kinds: [Pod], args: ['{{.Name']}]",
		"bad env name":     "commands: [{id: a, command: x, kinds: [Pod], env: {'A-B': x}}]",
		"unknown field":    "commands: [{id: a, command: x, kinds: [Pod], shell: true}]",
		"patch with args":  "commands: [{id: flux-reconcile, args: [x]}]",
		"key conflict all": "commands: [{id: a, command: x, kinds: ['*'], key: q}, {id: b, command: x, kinds: [Pod], key: q}]",
	}
	for name, yaml := range cases {
		if _, err := parseCommands([]byte(yaml), BuiltinCommands()); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	// Same key on kinds that never meet is fine; so is disabling an unknown id.
	ok := "commands: [{id: a, command: x, kinds: [Pod], key: r}, {id: gone, enabled: false}]"
	if _, err := parseCommands([]byte(ok), BuiltinCommands()); err != nil {
		t.Fatal(err)
	}
	// A user command takes its key from a built-in one on the same kind.
	cmds, err := parseCommands([]byte("commands: [{id: mine, command: x, kinds: [Kustomization.kustomize.toolkit.fluxcd.io], key: r}]"), BuiltinCommands())
	if err != nil {
		t.Fatal(err)
	}
	if cmdByID(cmds, "mine").Key != "r" || cmdByID(cmds, "flux-reconcile").Key != "" || cmdByID(cmds, "flux-reconcile-source").Key != "r" {
		t.Fatal("the user command must win the key on its kinds only")
	}
}

func TestStoreCommandsReload(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, CommandsFile, "commands: [{id: a, command: x, kinds: [Pod]}]")
	s, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s.Command("a"); !ok {
		t.Fatal("a not loaded")
	}
	if _, ok := s.Command("flux-reconcile"); !ok {
		t.Fatal("built-ins not loaded")
	}
	writeFile(t, dir, CommandsFile, "commands: [{id: a}]")
	if _, err := s.reload(CommandsFile); err == nil || s.CommandsError() == "" {
		t.Fatal("invalid file accepted")
	}
	if _, ok := s.Command("a"); !ok {
		t.Fatal("the last valid set must be kept")
	}
	writeFile(t, dir, CommandsFile, "")
	if _, err := s.reload(CommandsFile); err != nil || s.CommandsError() != "" {
		t.Fatal(err)
	}
	if _, ok := s.Command("a"); ok {
		t.Fatal("a still there after it was removed")
	}
}
