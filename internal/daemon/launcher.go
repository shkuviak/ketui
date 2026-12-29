package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
	"ketui/internal/server"
)

// Launcher implements `ketui`: reuse a compatible Backend, otherwise (re)start one, then open the
// browser. Every external effect is a field so tests can fake it.
type Launcher struct {
	Dir      string // runtime dir
	Version  string
	Protocol int32
	NoOpen   bool
	Out      io.Writer // where the URL is printed with NoOpen
	Warn     io.Writer // warnings (stderr)
	// Restart stops a running Backend first, so the new one gets this shell's environment.
	Restart bool
	// Kubeconfig is the kubeconfig Key (kube.Sources.Key) this shell would give a new Backend;
	// a running Backend with another one is reused with a warning. "" skips the check.
	Kubeconfig     string
	KubeconfigDesc string // the same, for humans

	// Hello calls SystemService.Hello over the unix socket.
	Hello func(ctx context.Context, socket string) (*ketuiv1.HelloResponse, error)
	// Code gets a single-use login code over the unix socket (SystemService.NewLoginCode).
	Code func(ctx context.Context, socket string) (string, error)
	// Redirect reports whether the browser can open a local redirect file (see openViaFile).
	Redirect func() bool
	// Alive reports whether a pid exists.
	Alive func(pid int) bool
	// Held reports whether the Backend lock is held (guards against signalling a recycled pid).
	Held func() bool
	// Signal sends a signal to a pid.
	Signal func(pid int, sig syscall.Signal) error
	// Spawn starts a detached `ketui serve`.
	Spawn func() error
	// Open opens a URL in the browser.
	Open func(url string) error

	StopTimeout  time.Duration // SIGTERM → SIGKILL; default 3s
	StartTimeout time.Duration // wait for the new Backend; default 5s
	PollInterval time.Duration // default 50ms
}

// NewLauncher returns a Launcher wired to the real system.
func NewLauncher(dir string, spawnArgs []string, noOpen bool) *Launcher {
	return &Launcher{
		Dir:      dir,
		Version:  Version,
		Protocol: Protocol,
		NoOpen:   noOpen,
		Out:      os.Stdout,
		Warn:     os.Stderr,
		Hello:    HelloSocket,
		Code:     LoginCodeSocket,
		Redirect: RedirectFileWorks,
		Alive:    processAlive,
		Held:     func() bool { return LockHeld(dir) },
		Signal:   signalPID,
		Spawn:    func() error { return SpawnDetached(spawnArgs) },
		Open:     OpenBrowser,
	}
}

func (l *Launcher) defaults() {
	if l.StopTimeout == 0 {
		l.StopTimeout = 3 * time.Second
	}
	if l.StartTimeout == 0 {
		l.StartTimeout = 5 * time.Second
	}
	if l.PollInterval == 0 {
		l.PollInterval = 50 * time.Millisecond
	}
	if l.Out == nil {
		l.Out = io.Discard
	}
	if l.Warn == nil {
		l.Warn = io.Discard
	}
}

// LoginURL is the URL that signs a browser in to the Backend on port with a login code. The code
// works once, for server.LoginCodeTTL; the Backend's token never goes in a URL.
func LoginURL(port int, code string) string {
	return fmt.Sprintf("http://127.0.0.1:%d/?code=%s", port, code)
}

// Run makes sure a compatible Backend runs and opens (or prints) its URL, which it returns.
func (l *Launcher) Run(ctx context.Context) (string, error) {
	l.defaults()
	info, _ := ReadInfo(l.Dir)
	if info != nil && l.Alive(info.PID) {
		ok, answered := l.check(ctx)
		if ok && !l.Restart {
			if l.Kubeconfig != "" && info.Kubeconfig != "" && info.Kubeconfig != l.Kubeconfig {
				fmt.Fprintf(l.Warn, "ketui: the running backend reads kubeconfig from %s, not %s; run `ketui --restart` to switch (this ends its streams and port-forwards)\n",
					firstNonEmpty(info.KubeconfigDesc, info.Kubeconfig), firstNonEmpty(l.KubeconfigDesc, l.Kubeconfig))
			}
			return l.open(ctx, info)
		}
		// Only signal the pid if it is really a Backend: it answered, or it holds the lock.
		if answered || l.Held() {
			if err := l.stop(ctx, info.PID); err != nil {
				return "", err
			}
		}
	}
	oldPID := 0
	if info != nil {
		oldPID = info.PID
	}
	if err := l.Spawn(); err != nil {
		return "", fmt.Errorf("starting backend: %w", err)
	}
	info, err := l.waitReady(ctx, oldPID)
	if err != nil {
		return "", err
	}
	// Another program on the usual port gets the requests, and the session cookie, of KETUI tabs
	// left open there: cookies ignore ports.
	if info.Port != DefaultPort {
		fmt.Fprintf(l.Warn, "ketui: port %d is not available, probably used by another program; using port %d. Close any KETUI tab still open on port %d\n",
			DefaultPort, info.Port, DefaultPort)
	}
	return l.open(ctx, info)
}

// check calls Hello: ok means compatible, answered means the Backend responded at all.
func (l *Launcher) check(ctx context.Context) (ok, answered bool) {
	hctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	res, err := l.Hello(hctx, filepath.Join(l.Dir, SocketFile))
	if err != nil {
		return false, false
	}
	return res.GetCompatible() && server.Compatible(res.GetBackendVersion(), res.GetProtocol(), l.Version, l.Protocol), true
}

func (l *Launcher) stop(ctx context.Context, pid int) error {
	_ = l.Signal(pid, syscall.SIGTERM)
	if l.waitDead(ctx, pid, l.StopTimeout) {
		return nil
	}
	_ = l.Signal(pid, syscall.SIGKILL)
	if l.waitDead(ctx, pid, time.Second) {
		return nil
	}
	return fmt.Errorf("backend pid %d did not exit", pid)
}

func (l *Launcher) waitDead(ctx context.Context, pid int, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for {
		if !l.Alive(pid) {
			return true
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			return false
		}
		time.Sleep(l.PollInterval)
	}
}

// waitReady waits for backend.json to name a new live pid that answers Hello compatibly.
func (l *Launcher) waitReady(ctx context.Context, oldPID int) (*Info, error) {
	deadline := time.Now().Add(l.StartTimeout)
	var lastErr error = errors.New("backend.json not written")
	for {
		info, err := ReadInfo(l.Dir)
		if err != nil {
			lastErr = err
		} else if info != nil && info.PID != oldPID && l.Alive(info.PID) {
			ok, answered := l.check(ctx)
			if ok {
				return info, nil
			}
			if answered {
				return nil, fmt.Errorf("the started backend (version %s) is not compatible with this ketui (%s)", info.Version, l.Version)
			}
			lastErr = errors.New("backend does not answer yet")
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("backend did not start within %s (see %s): %w", l.StartTimeout, filepath.Join(CacheDir(), "backend.log"), lastErr)
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		time.Sleep(l.PollInterval)
	}
}

func (l *Launcher) open(ctx context.Context, info *Info) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	code, err := l.Code(cctx, filepath.Join(l.Dir, SocketFile))
	cancel()
	if err != nil {
		return "", fmt.Errorf("getting a login code from the backend: %w", err)
	}
	u := LoginURL(info.Port, code)
	if l.NoOpen {
		fmt.Fprintln(l.Out, u)
		return u, nil
	}
	target := u
	if l.Redirect != nil && l.Redirect() {
		if f, err := writeRedirect(l.Dir, u); err == nil {
			target = f
		} else {
			fmt.Fprintf(l.Warn, "ketui: %v; opening the URL directly\n", err)
		}
	}
	if err := l.Open(target); err != nil {
		fmt.Fprintf(l.Out, "could not open a browser (%v); open this URL:\n%s\n", err, u)
	}
	return u, nil
}

// socketClient is a SystemService client over a unix socket; close releases its connections.
func socketClient(socket string) (c ketuiv1connect.SystemServiceClient, close func()) {
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socket)
		},
	}}
	return ketuiv1connect.NewSystemServiceClient(hc, "http://ketui"), hc.CloseIdleConnections
}

// LoginCodeSocket calls SystemService.NewLoginCode over a unix socket.
func LoginCodeSocket(ctx context.Context, socket string) (string, error) {
	c, done := socketClient(socket)
	defer done()
	res, err := c.NewLoginCode(ctx, connect.NewRequest(&ketuiv1.NewLoginCodeRequest{}))
	if err != nil {
		return "", err
	}
	return res.Msg.GetCode(), nil
}

// HelloSocket calls SystemService.Hello over a unix socket.
func HelloSocket(ctx context.Context, socket string) (*ketuiv1.HelloResponse, error) {
	c, done := socketClient(socket)
	defer done()
	res, err := c.Hello(ctx, connect.NewRequest(&ketuiv1.HelloRequest{ClientVersion: Version, ClientKind: "launcher"}))
	if err != nil {
		return nil, err
	}
	return res.Msg, nil
}

// SpawnDetached starts this executable with args in a new session (Unix) or a new process group
// without a console window (Windows), with stdio sent to
// ~/.cache/ketui/backend.log.
func SpawnDetached(args []string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(CacheDir(), 0o700); err != nil {
		return err
	}
	logf, err := os.OpenFile(filepath.Join(CacheDir(), "backend.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer logf.Close()
	devnull, err := os.Open(os.DevNull)
	if err != nil {
		return err
	}
	defer devnull.Close()
	cmd := exec.Command(exe, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = devnull, logf, logf
	cmd.SysProcAttr = detachedAttr()
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}
