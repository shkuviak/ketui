package server

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

// A fake program: prints its arguments and KUBECONFIG/EXTRA on stdout, a line on stderr, sleeps
// $SLEEP seconds, then exits with $CODE.
const fakeProgram = `#!/bin/sh
printf 'args:'
for a in "$@"; do printf ' [%s]' "$a"; done
printf '\n'
echo "kubeconfig=$KUBECONFIG extra=$EXTRA"
echo "to stderr" >&2
sleep "${SLEEP:-0}"
exit "${CODE:-0}"
`

// skipWithoutSh skips tests whose fake programs are shell scripts.
func skipWithoutSh(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake programs are #!/bin/sh scripts")
	}
}

func commandsHarness(t *testing.T, extra string) (*harness, ketuiv1connect.CommandServiceClient) {
	t.Helper()
	skipWithoutSh(t)
	dir := t.TempDir()
	prog := filepath.Join(dir, "fake-cli")
	if err := os.WriteFile(prog, []byte(fakeProgram), 0o755); err != nil {
		t.Fatal(err)
	}
	yaml := `commands:
  - id: echo
    label: Echo
    key: e
    kinds: [Pod, Deployment.apps]
    command: ` + prog + `
    args: [get, "{{.Resource}}", "{{.Name}}", -n, "{{.Namespace}}", --context, "{{.Context}}"]
    env: {EXTRA: "{{.Kind}}"}
    mutating: false
  - id: fail
    kinds: [Pod]
    command: ` + prog + `
    env: {CODE: "3"}
  - id: slow
    kinds: [Pod]
    command: ` + prog + `
    env: {SLEEP: "30"}
    timeout: 1s
    mutating: false
  - id: missing
    kinds: ["*"]
    command: definitely-not-a-ketui-program
` + extra
	h := newHarness(t, harnessOpts{commandsYAML: yaml, kubeconfig: "/tmp/kc.yaml", configYAML: "contexts:\n  ro: {readOnly: true}\n"})
	return h, ketuiv1connect.NewCommandServiceClient(h.bearer(), h.http.URL)
}

type runResult struct {
	argv   []string
	stdout string
	stderr string
	exit   *ketuiv1.CommandExit
	err    error
}

func runCmd(t *testing.T, c ketuiv1connect.CommandServiceClient, id, contextName, kind, group, name, confirm string) runResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stream, err := c.RunCommand(ctx, connect.NewRequest(&ketuiv1.RunCommandRequest{
		Ref:       &ketuiv1.ResourceRef{Context: contextName, Kind: &ketuiv1.KindRef{Group: group, Kind: kind}, Namespace: "default", Name: name},
		CommandId: id, ConfirmName: confirm,
	}))
	if err != nil {
		return runResult{err: err}
	}
	var r runResult
	for stream.Receive() {
		switch e := stream.Msg().Event.(type) {
		case *ketuiv1.RunCommandEvent_Started:
			r.argv = e.Started.Argv
		case *ketuiv1.RunCommandEvent_Output:
			if e.Output.Stderr {
				r.stderr += e.Output.Text
			} else {
				r.stdout += e.Output.Text
			}
		case *ketuiv1.RunCommandEvent_Exit:
			r.exit = e.Exit
		}
	}
	r.err = stream.Err()
	return r
}

func TestRefuseOptionLike(t *testing.T) {
	ref := func(mod func(*ketuiv1.ResourceRef)) *ketuiv1.ResourceRef {
		r := &ketuiv1.ResourceRef{
			Context: "dev", Namespace: "default", Name: "api-1",
			Kind: &ketuiv1.KindRef{Group: "apps", Version: "v1", Kind: "Deployment"},
		}
		mod(r)
		return r
	}
	if err := refuseOptionLike(ref(func(*ketuiv1.ResourceRef) {})); err != nil {
		t.Fatalf("ordinary ref: %v", err)
	}
	if err := refuseOptionLike(ref(func(r *ketuiv1.ResourceRef) { r.Namespace = "" })); err != nil {
		t.Fatalf("cluster-scoped ref: %v", err)
	}
	for field, mod := range map[string]func(*ketuiv1.ResourceRef){
		"name":      func(r *ketuiv1.ResourceRef) { r.Name = "--all" },
		"namespace": func(r *ketuiv1.ResourceRef) { r.Namespace = "-A" },
		"context":   func(r *ketuiv1.ResourceRef) { r.Context = "--x" },
		"kind":      func(r *ketuiv1.ResourceRef) { r.Kind.Kind = "--x" },
		"group":     func(r *ketuiv1.ResourceRef) { r.Kind.Group = "--x" },
		"version":   func(r *ketuiv1.ResourceRef) { r.Kind.Version = "--x" },
	} {
		if err := refuseOptionLike(ref(mod)); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Errorf("%s: %v, want InvalidArgument", field, err)
		}
	}
}

func TestRunCommandRefusesOptionLikeName(t *testing.T) {
	_, c := commandsHarness(t, "")
	r := runCmd(t, c, "echo", "dev", "Pod", "", "--all", "")
	if connect.CodeOf(r.err) != connect.CodeInvalidArgument || r.argv != nil {
		t.Fatalf("err = %v, argv = %v", r.err, r.argv)
	}
}

func TestRunCommandStreamsOutput(t *testing.T) {
	_, c := commandsHarness(t, "")
	r := runCmd(t, c, "echo", "dev", "Deployment", "apps", "api", "")
	if r.err != nil {
		t.Fatal(r.err)
	}
	if want := "args: [get] [deployments] [api] [-n] [default] [--context] [dev]\nkubeconfig=/tmp/kc.yaml extra=Deployment\n"; r.stdout != want {
		t.Fatalf("stdout = %q, want %q", r.stdout, want)
	}
	if r.stderr != "to stderr\n" {
		t.Fatalf("stderr = %q", r.stderr)
	}
	if len(r.argv) != 8 || !strings.HasSuffix(r.argv[0], "fake-cli") || r.argv[3] != "api" {
		t.Fatalf("argv = %v", r.argv)
	}
	if r.exit == nil || r.exit.Code != 0 || r.exit.Error != "" {
		t.Fatalf("exit = %v", r.exit)
	}
}

func TestRunCommandNoShellInjection(t *testing.T) {
	_, c := commandsHarness(t, "")
	r := runCmd(t, c, "echo", "dev", "Pod", "", "x; touch /tmp/pwned $(id)", "")
	if r.err != nil {
		t.Fatal(r.err)
	}
	if !strings.Contains(r.stdout, "[x; touch /tmp/pwned $(id)]") {
		t.Fatalf("the name must stay one literal argument: %q", r.stdout)
	}
}

func TestRunCommandExitCodeAndTimeout(t *testing.T) {
	_, c := commandsHarness(t, "")
	r := runCmd(t, c, "fail", "dev", "Pod", "", "api-1", "")
	if r.err != nil || r.exit == nil || r.exit.Code != 3 || r.exit.Error != "" {
		t.Fatalf("fail: %+v", r)
	}
	start := time.Now()
	r = runCmd(t, c, "slow", "dev", "Pod", "", "api-1", "")
	if r.err != nil || r.exit == nil || !strings.Contains(r.exit.Error, "timed out after 1s") {
		t.Fatalf("slow: %+v", r)
	}
	if d := time.Since(start); d > 8*time.Second {
		t.Fatalf("timeout took %s", d)
	}
}

func TestRunCommandCancel(t *testing.T) {
	_, c := commandsHarness(t, "")
	ctx, cancel := context.WithCancel(context.Background())
	stream, err := c.RunCommand(ctx, connect.NewRequest(&ketuiv1.RunCommandRequest{
		Ref:       &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: "api-1"},
		CommandId: "slow",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() { // started
		t.Fatal(stream.Err())
	}
	start := time.Now()
	cancel()
	for stream.Receive() {
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("cancel took %s", d)
	}
}

func TestRunCommandRefusals(t *testing.T) {
	_, c := commandsHarness(t, "")
	cases := []struct {
		name                       string
		id, ctx, kind, group, conf string
		code                       connect.Code
	}{
		{"unknown command", "nope", "dev", "Pod", "", "", connect.CodeInvalidArgument},
		{"kind it doesn't apply to", "fail", "dev", "Deployment", "apps", "", connect.CodeInvalidArgument},
		{"program not found", "missing", "dev", "Pod", "", "", connect.CodeFailedPrecondition},
		{"read-only context", "fail", "ro", "Pod", "", "", connect.CodePermissionDenied},
		{"protected context without the name", "fail", "prod-eu", "Pod", "", "", connect.CodeFailedPrecondition},
		{"protected context, wrong name", "fail", "prod-eu", "Pod", "", "api-2", connect.CodeFailedPrecondition},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := runCmd(t, c, tc.id, tc.ctx, tc.kind, tc.group, "api-1", tc.conf)
			if connect.CodeOf(r.err) != tc.code {
				t.Fatalf("got %v (%v), want %v", connect.CodeOf(r.err), r.err, tc.code)
			}
			if r.exit != nil {
				t.Fatal("the program must not run")
			}
		})
	}
	// Protected with the name: runs. A non-mutating command runs even in a read-only Context.
	if r := runCmd(t, c, "fail", "prod-eu", "Pod", "", "api-1", "api-1"); r.err != nil || r.exit.GetCode() != 3 {
		t.Fatalf("protected + name: %+v", r)
	}
	if r := runCmd(t, c, "echo", "ro", "Pod", "", "api-1", ""); r.err != nil || r.exit.GetCode() != 0 {
		t.Fatalf("read-only, non-mutating: %+v", r)
	}
}

func TestWatchCommands(t *testing.T) {
	h, c := commandsHarness(t, "")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.WatchCommands(ctx, connect.NewRequest(&ketuiv1.WatchCommandsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	res := stream.Msg()
	if res.Error != "" || res.Path != h.cfg.Path("commands.yaml") {
		t.Fatalf("error=%q path=%q", res.Error, res.Path)
	}
	byID := map[string]*ketuiv1.Command{}
	for _, cmd := range res.Commands {
		byID[cmd.Id] = cmd
	}
	echo := byID["echo"]
	if echo == nil || !echo.Available || echo.Mutating || echo.Key != "e" || echo.Output != "dock" || echo.Builtin || len(echo.Kinds) != 2 || echo.Kinds[1].Group != "apps" {
		t.Fatalf("echo = %v", echo)
	}
	if m := byID["missing"]; m == nil || m.Available || !strings.Contains(m.UnavailableReason, "not found") || len(m.Kinds) != 0 {
		t.Fatalf("missing = %v", m)
	}
	if f := byID["flux-reconcile"]; f == nil || !f.Builtin || f.Key != "r" {
		t.Fatalf("flux-reconcile = %v", f)
	}
	if byID["fail"].TimeoutSeconds != 300 || !byID["fail"].Mutating {
		t.Fatalf("defaults: %v", byID["fail"])
	}

	// A broken file reports its error and keeps the last valid set.
	if err := h.cfg.Watch(ctx); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, h.cfg.Path("commands.yaml"), "commands:\n  - id: Bad Id\n")
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	res = stream.Msg()
	if !strings.Contains(res.Error, "commands.yaml") || !slices.ContainsFunc(res.Commands, func(c *ketuiv1.Command) bool { return c.Id == "echo" }) {
		t.Fatalf("after a broken write: error=%q, %d commands", res.Error, len(res.Commands))
	}
}

// Without --kubeconfig, a command gets a temporary kubeconfig holding only its Context, removed
// when it ends.
func TestRunCommandGetsOneContextKubeconfig(t *testing.T) {
	skipWithoutSh(t)
	dir := t.TempDir()
	prog := filepath.Join(dir, "show-kubeconfig")
	script := "#!/bin/sh\necho \"$KUBECONFIG\"\ncat \"$KUBECONFIG\"\necho \"arg=$1\"\n"
	if err := os.WriteFile(prog, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	yaml := "commands:\n  - id: show\n    kinds: [Pod]\n    command: " + prog + "\n    args: [\"{{.Kubeconfig}}\"]\n    mutating: false\n"
	h := newHarness(t, harnessOpts{commandsYAML: yaml})
	c := ketuiv1connect.NewCommandServiceClient(h.bearer(), h.http.URL)
	r := runCmd(t, c, "show", "dev", "Pod", "", "web-1", "")
	if r.err != nil {
		t.Fatal(r.err)
	}
	lines := strings.Split(strings.TrimSpace(r.stdout), "\n")
	if len(lines) != 3 || lines[1] != "current-context: dev" || lines[2] != "arg="+lines[0] || !strings.Contains(lines[0], "ketui-kubeconfig-") {
		t.Fatalf("stdout = %q", r.stdout)
	}
	if _, err := os.Stat(lines[0]); !os.IsNotExist(err) {
		t.Fatalf("temporary kubeconfig not removed: %v", err)
	}
}
