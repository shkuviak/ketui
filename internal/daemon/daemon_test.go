package daemon

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
	"ketui/internal/kube"
	"ketui/internal/server"
)

// shortDir returns a temp dir with a short path (unix socket paths are limited to ~108 bytes).
func shortDir(t *testing.T) string {
	t.Helper()
	d, err := os.MkdirTemp("", "ketui")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(d) })
	return d
}

// fakeBackend serves SystemService.Hello on the runtime dir's unix socket.
type fakeBackend struct {
	srv *http.Server
	ln  net.Listener
}

type helloHandler struct{ version string }

func (h helloHandler) Hello(_ context.Context, req *connect.Request[ketuiv1.HelloRequest]) (*connect.Response[ketuiv1.HelloResponse], error) {
	return connect.NewResponse(&ketuiv1.HelloResponse{
		BackendVersion: h.version, Protocol: Protocol,
		Compatible: server.Compatible(h.version, Protocol, req.Msg.ClientVersion, Protocol),
	}), nil
}

func (h helloHandler) NewLoginCode(context.Context, *connect.Request[ketuiv1.NewLoginCodeRequest]) (*connect.Response[ketuiv1.NewLoginCodeResponse], error) {
	return connect.NewResponse(&ketuiv1.NewLoginCodeResponse{Code: "code-" + h.version}), nil
}

func startFakeBackend(t *testing.T, dir, version string) *fakeBackend {
	t.Helper()
	sock := filepath.Join(dir, SocketFile)
	_ = os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle(ketuiv1connect.NewSystemServiceHandler(helloHandler{version}))
	fb := &fakeBackend{srv: &http.Server{Handler: mux}, ln: ln}
	go func() { _ = fb.srv.Serve(ln) }()
	t.Cleanup(fb.stop)
	return fb
}

func (f *fakeBackend) stop() { _ = f.srv.Close() }

// fakeProcs tracks which fake pids are alive and records signals.
type fakeProcs struct {
	mu      sync.Mutex
	alive   map[int]bool
	signals []string
	onTerm  func(pid int)
}

func (p *fakeProcs) Alive(pid int) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.alive[pid]
}

func (p *fakeProcs) Signal(pid int, sig syscall.Signal) error {
	p.mu.Lock()
	p.signals = append(p.signals, sig.String())
	on := p.onTerm
	p.mu.Unlock()
	if on != nil {
		on(pid)
	}
	return nil
}

func newTestLauncher(dir string, procs *fakeProcs) (*Launcher, *[]string, *bytes.Buffer) {
	var opened []string
	out := &bytes.Buffer{}
	l := &Launcher{
		Dir: dir, Version: "1.0.0", Protocol: Protocol, Out: out,
		Hello:        HelloSocket,
		Code:         LoginCodeSocket,
		Alive:        procs.Alive,
		Held:         func() bool { return true },
		Signal:       procs.Signal,
		Spawn:        func() error { return errors.New("spawn not expected") },
		Open:         func(u string) error { opened = append(opened, u); return nil },
		StopTimeout:  200 * time.Millisecond,
		StartTimeout: 2 * time.Second,
		PollInterval: 10 * time.Millisecond,
	}
	return l, &opened, out
}

func TestLauncherReusesCompatibleBackend(t *testing.T) {
	dir := shortDir(t)
	startFakeBackend(t, dir, "1.0.0")
	if err := WriteInfo(dir, &Info{PID: 100, Port: 7787, Token: "tok", Version: "1.0.0"}); err != nil {
		t.Fatal(err)
	}
	procs := &fakeProcs{alive: map[int]bool{100: true}}
	l, opened, _ := newTestLauncher(dir, procs)
	u, err := l.Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if u != "http://127.0.0.1:7787/?code=code-1.0.0" || len(*opened) != 1 || (*opened)[0] != u {
		t.Fatalf("url %q opened %v", u, *opened)
	}
	if len(procs.signals) != 0 {
		t.Fatalf("signals %v", procs.signals)
	}
}

func TestLauncherRestartsIncompatibleBackend(t *testing.T) {
	dir := shortDir(t)
	old := startFakeBackend(t, dir, "0.9.0")
	if err := WriteInfo(dir, &Info{PID: 100, Port: 7787, Token: "old", Version: "0.9.0"}); err != nil {
		t.Fatal(err)
	}
	procs := &fakeProcs{alive: map[int]bool{100: true}}
	// The old Backend ignores SIGTERM; SIGKILL kills it.
	procs.onTerm = func(pid int) {
		if procs.signals[len(procs.signals)-1] == syscall.SIGKILL.String() {
			old.stop()
			delete(procs.alive, pid)
		}
	}
	l, opened, _ := newTestLauncher(dir, procs)
	spawned := 0
	l.Spawn = func() error {
		spawned++
		go func() {
			time.Sleep(50 * time.Millisecond)
			startFakeBackend(t, dir, "1.0.0")
			procs.mu.Lock()
			procs.alive[200] = true
			procs.mu.Unlock()
			_ = WriteInfo(dir, &Info{PID: 200, Port: 9000, Token: "new", Version: "1.0.0"})
		}()
		return nil
	}
	u, err := l.Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if spawned != 1 || u != "http://127.0.0.1:9000/?code=code-1.0.0" || len(*opened) != 1 {
		t.Fatalf("spawned %d url %q opened %v", spawned, u, *opened)
	}
	if strings.Join(procs.signals, ",") != "terminated,killed" {
		t.Fatalf("signals %v", procs.signals)
	}
}

func TestLauncherSpawnsWhenNothingRuns(t *testing.T) {
	dir := shortDir(t)
	procs := &fakeProcs{alive: map[int]bool{}}
	l, _, out := newTestLauncher(dir, procs)
	l.NoOpen = true
	l.Spawn = func() error {
		startFakeBackend(t, dir, "dev")
		procs.alive[300] = true
		return WriteInfo(dir, &Info{PID: 300, Port: 1234, Token: "t", Version: "dev"})
	}
	u, err := l.Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != u || u != "http://127.0.0.1:1234/?code=code-dev" {
		t.Fatalf("printed %q url %q", out.String(), u)
	}
}

func TestLauncherWarnsWhenDefaultPortIsTaken(t *testing.T) {
	for _, c := range []struct {
		name string
		port int
		warn bool
	}{{"default port", DefaultPort, false}, {"other port", 1234, true}} {
		t.Run(c.name, func(t *testing.T) {
			dir := shortDir(t)
			procs := &fakeProcs{alive: map[int]bool{}}
			l, _, _ := newTestLauncher(dir, procs)
			warn := &bytes.Buffer{}
			l.Warn = warn
			l.Spawn = func() error {
				startFakeBackend(t, dir, "1.0.0")
				procs.alive[300] = true
				return WriteInfo(dir, &Info{PID: 300, Port: c.port, Token: "t", Version: "1.0.0"})
			}
			if _, err := l.Run(context.Background()); err != nil {
				t.Fatal(err)
			}
			if got := strings.Contains(warn.String(), "port 7787 is not available"); got != c.warn {
				t.Fatalf("warned = %v, want %v: %q", got, c.warn, warn.String())
			}
		})
	}
}

func TestLauncherDoesNotSignalRecycledPID(t *testing.T) {
	dir := shortDir(t)
	// backend.json names a live pid, but nothing answers and nobody holds the lock.
	if err := WriteInfo(dir, &Info{PID: 100, Port: 1, Token: "x"}); err != nil {
		t.Fatal(err)
	}
	procs := &fakeProcs{alive: map[int]bool{100: true}}
	l, _, _ := newTestLauncher(dir, procs)
	l.Held = func() bool { return false }
	l.Spawn = func() error {
		startFakeBackend(t, dir, "1.0.0")
		procs.alive[101] = true
		return WriteInfo(dir, &Info{PID: 101, Port: 2, Token: "y", Version: "1.0.0"})
	}
	if _, err := l.Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(procs.signals) != 0 {
		t.Fatalf("signalled an unrelated process: %v", procs.signals)
	}
}

func TestLauncherTimesOut(t *testing.T) {
	dir := shortDir(t)
	l, _, _ := newTestLauncher(dir, &fakeProcs{alive: map[int]bool{}})
	l.StartTimeout = 100 * time.Millisecond
	l.Spawn = func() error { return nil }
	if _, err := l.Run(context.Background()); err == nil {
		t.Fatal("expected timeout")
	}
}

func TestLock(t *testing.T) {
	dir := shortDir(t)
	l, err := AcquireLock(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireLock(dir); !errors.Is(err, ErrLocked) {
		t.Fatalf("second lock: %v", err)
	}
	if !LockHeld(dir) {
		t.Fatal("LockHeld = false")
	}
	l.Release()
	if LockHeld(dir) {
		t.Fatal("LockHeld after release")
	}
}

// idleManager is a minimal kube.Manager for Serve tests.
type idleManager struct {
	mu     sync.Mutex
	active []string
	closed bool
}

func (m *idleManager) Contexts() []*ketuiv1.ContextInfo { return nil }
func (m *idleManager) ContextKubeconfig(string) ([]byte, error) {
	return nil, errors.New("none")
}
func (m *idleManager) SubscribeContexts(ctx context.Context) <-chan kube.ContextEvent {
	ch := make(chan kube.ContextEvent)
	go func() { <-ctx.Done(); close(ch) }()
	return ch
}
func (m *idleManager) Clients(string) (*kube.Clients, error) { return nil, errors.New("none") }
func (*idleManager) BuiltinKinds() []*ketuiv1.Kind           { return nil }
func (m *idleManager) Kinds(context.Context, string) ([]*ketuiv1.Kind, error) {
	return nil, nil
}
func (*idleManager) Namespaces(context.Context, string) ([]string, error) { return nil, nil }
func (*idleManager) Prefetch(string, []string, []*ketuiv1.KindRef) error  { return nil }
func (m *idleManager) ResolveKind(context.Context, string, *ketuiv1.KindRef) (schema.GroupVersionResource, *ketuiv1.Kind, error) {
	return schema.GroupVersionResource{}, nil, errors.New("none")
}
func (m *idleManager) Relations(*ketuiv1.KindRef) []*ketuiv1.RelationInfo { return nil }
func (m *idleManager) Search(context.Context, *ketuiv1.SearchRequest) ([]*ketuiv1.Summary, error) {
	return nil, nil
}
func (m *idleManager) Watch(context.Context, *ketuiv1.WatchRequest) (<-chan *ketuiv1.WatchEvent, error) {
	return nil, errors.New("none")
}
func (m *idleManager) WatchGraph(context.Context, *ketuiv1.WatchGraphRequest) (<-chan *ketuiv1.Graph, error) {
	return nil, errors.New("none")
}
func (m *idleManager) WatchProblems(context.Context, *ketuiv1.WatchProblemsRequest) (<-chan *ketuiv1.WatchProblemsResponse, error) {
	return nil, errors.New("none")
}
func (m *idleManager) Summarize(string, any) (*ketuiv1.Summary, error) { return nil, nil }
func (m *idleManager) ActiveContexts() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.active
}
func (m *idleManager) Close() {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
}

func TestServeLifecycle(t *testing.T) {
	dir, cfgDir := shortDir(t), t.TempDir()
	mgr := &idleManager{active: []string{"dev"}}
	var gotOpts kube.Options
	ready := make(chan *Info, 1)
	done := make(chan error, 1)
	go func() {
		done <- Serve(context.Background(), ServeOptions{
			RuntimeDir: dir, ConfigDir: cfgDir,
			NewManager:  func(o kube.Options) (kube.Manager, error) { gotOpts = o; return mgr, nil },
			KubeOptions: kube.Options{Kubeconfig: "/x/kubeconfig"},
			IdleCheck:   20 * time.Millisecond, ClientGrace: 50 * time.Millisecond,
			Ready: func(i *Info) { ready <- i },
		})
	}()
	var info *Info
	select {
	case info = <-ready:
	case err := <-done:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("not ready")
	}
	if gotOpts.Kubeconfig != "/x/kubeconfig" || gotOpts.ContextIdle != 600 {
		t.Fatalf("kube options %+v", gotOpts)
	}
	onDisk, err := ReadInfo(dir)
	if err != nil || onDisk == nil || onDisk.PID != os.Getpid() || onDisk.Token != info.Token || len(info.Token) != 64 {
		t.Fatalf("backend.json %+v %v", onDisk, err)
	}
	if fi, _ := os.Stat(filepath.Join(dir, InfoFile)); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("backend.json mode %v", fi.Mode().Perm())
	}
	if fi, _ := os.Stat(filepath.Join(dir, SocketFile)); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode %v", fi.Mode().Perm())
	}
	// Second Backend: locked out.
	if err := Serve(context.Background(), ServeOptions{RuntimeDir: dir, ConfigDir: cfgDir}); !errors.Is(err, ErrLocked) {
		t.Fatalf("second serve: %v", err)
	}
	// The socket answers without a token.
	res, err := HelloSocket(context.Background(), filepath.Join(dir, SocketFile))
	if err != nil || res.Protocol != Protocol {
		t.Fatalf("hello: %v %v", res, err)
	}
	// The TCP listener needs the token.
	resp, err := http.Get("http://127.0.0.1:" + strconv.Itoa(info.Port) + "/healthz")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("healthz %v %v", resp, err)
	}

	// Warm Context: no shutdown even though no client is connected.
	select {
	case err := <-done:
		t.Fatalf("exited while a Context was warm: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	mgr.mu.Lock()
	mgr.active = nil
	mgr.mu.Unlock()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("did not shut down when idle")
	}
	if _, err := os.Stat(filepath.Join(dir, InfoFile)); !os.IsNotExist(err) {
		t.Fatal("backend.json not removed")
	}
	if _, err := os.Stat(filepath.Join(dir, SocketFile)); !os.IsNotExist(err) {
		t.Fatal("socket not removed")
	}
	if !mgr.closed {
		t.Fatal("manager not closed")
	}
	if LockHeld(dir) {
		t.Fatal("lock not released")
	}
}

func TestRuntimeDirFallsBackWhenSocketPathTooLong(t *testing.T) {
	long := filepath.Join(t.TempDir(), strings.Repeat("x", 120))
	t.Setenv("XDG_RUNTIME_DIR", long)
	dir, err := RuntimeDir()
	if err != nil {
		t.Fatal(err)
	}
	if p := filepath.Join(dir, SocketFile); len(p) > maxSocketPath {
		t.Fatalf("socket path still too long: %s", p)
	}
}

func TestDevVersionFrom(t *testing.T) {
	mtime := time.Date(2026, 12, 8, 10, 15, 30, 0, time.UTC)
	cases := []struct {
		settings map[string]string
		want     string
	}{
		{map[string]string{}, "dev"},
		{map[string]string{"vcs.revision": "0123456789abcdef0123"}, "dev-0123456789ab"},
		{map[string]string{"vcs.revision": "0123456789abcdef", "vcs.modified": "false"}, "dev-0123456789ab"},
		{map[string]string{"vcs.revision": "0123456789abcdef", "vcs.modified": "true"}, "dev-0123456789ab-dirty-20261208T101530"},
	}
	for _, c := range cases {
		if got := devVersionFrom(c.settings, mtime); got != c.want {
			t.Errorf("devVersionFrom(%v) = %q, want %q", c.settings, got, c.want)
		}
	}
	// Two dirty rebuilds of the same commit differ, so the launcher restarts the old Backend.
	a := devVersionFrom(map[string]string{"vcs.revision": "abc", "vcs.modified": "true"}, mtime)
	b := devVersionFrom(map[string]string{"vcs.revision": "abc", "vcs.modified": "true"}, mtime.Add(time.Minute))
	if a == b || server.Compatible(a, Protocol, b, Protocol) {
		t.Fatalf("%q and %q must be incompatible", a, b)
	}
}

func TestLauncherWarnsOnOtherKubeconfig(t *testing.T) {
	dir := shortDir(t)
	startFakeBackend(t, dir, "1.0.0")
	if err := WriteInfo(dir, &Info{PID: 100, Port: 7787, Token: "tok", Version: "1.0.0", Kubeconfig: "dir:/a env:", KubeconfigDesc: "/a"}); err != nil {
		t.Fatal(err)
	}
	procs := &fakeProcs{alive: map[int]bool{100: true}}
	l, opened, _ := newTestLauncher(dir, procs)
	warn := &bytes.Buffer{}
	l.Warn, l.Kubeconfig, l.KubeconfigDesc = warn, "dir:/b env:", "/b"
	if _, err := l.Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(*opened) != 1 || len(procs.signals) != 0 {
		t.Fatalf("opened %v signals %v", *opened, procs.signals)
	}
	if w := warn.String(); !strings.Contains(w, "reads kubeconfig from /a, not /b") || !strings.Contains(w, "--restart") {
		t.Fatalf("warning %q", w)
	}

	// Same kubeconfig: no warning.
	warn.Reset()
	l.Kubeconfig = "dir:/a env:"
	if _, err := l.Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if warn.Len() != 0 {
		t.Fatalf("unexpected warning %q", warn.String())
	}
}

func TestLauncherRestartFlagReplacesCompatibleBackend(t *testing.T) {
	dir := shortDir(t)
	old := startFakeBackend(t, dir, "1.0.0")
	if err := WriteInfo(dir, &Info{PID: 100, Port: 7787, Token: "old", Version: "1.0.0"}); err != nil {
		t.Fatal(err)
	}
	procs := &fakeProcs{alive: map[int]bool{100: true}}
	procs.onTerm = func(pid int) {
		old.stop()
		procs.mu.Lock()
		delete(procs.alive, pid)
		procs.mu.Unlock()
	}
	l, _, _ := newTestLauncher(dir, procs)
	l.Restart = true
	l.Spawn = func() error {
		go func() {
			time.Sleep(50 * time.Millisecond)
			startFakeBackend(t, dir, "1.0.0")
			procs.mu.Lock()
			procs.alive[200] = true
			procs.mu.Unlock()
			_ = WriteInfo(dir, &Info{PID: 200, Port: 9000, Token: "new", Version: "1.0.0"})
		}()
		return nil
	}
	u, err := l.Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if u != "http://127.0.0.1:9000/?code=code-1.0.0" || strings.Join(procs.signals, ",") != "terminated" {
		t.Fatalf("url %q signals %v", u, procs.signals)
	}
}

func TestLauncherOpensRedirectFile(t *testing.T) {
	dir := shortDir(t)
	startFakeBackend(t, dir, "1.0.0")
	if err := WriteInfo(dir, &Info{PID: 100, Port: 7787, Token: "tok", Version: "1.0.0"}); err != nil {
		t.Fatal(err)
	}
	l, opened, _ := newTestLauncher(dir, &fakeProcs{alive: map[int]bool{100: true}})
	l.Redirect = func() bool { return true }
	u, err := l.Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	page := filepath.Join(dir, RedirectFile)
	// The browser gets the file, not the URL with the code.
	if len(*opened) != 1 || (*opened)[0] != fileURL(page) || strings.Contains((*opened)[0], "code=") {
		t.Fatalf("opened %v", *opened)
	}
	b, err := os.ReadFile(page)
	if err != nil || !strings.Contains(string(b), `content="0;url=`+u+`"`) || strings.Contains(string(b), "tok") {
		t.Fatalf("page %q %v", b, err)
	}
	if fi, _ := os.Stat(page); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("page mode %v", fi.Mode().Perm())
	}
}
