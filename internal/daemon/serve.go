package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"ketui/internal/config"
	"ketui/internal/diag"
	"ketui/internal/kube"
	"ketui/internal/server"
)

// DefaultPort is the TCP port of `ketui serve` without --port.
const DefaultPort = 7787

// ServeOptions configures `ketui serve`.
type ServeOptions struct {
	Port       int    // preferred TCP port; if busy (or 0), a random free port
	Dev        bool   // accept the Vite dev origin
	RuntimeDir string // default RuntimeDir()
	ConfigDir  string // default config.Dir()
	Static     fs.FS
	Logger     *slog.Logger
	Logs       *diag.Logs // what Logger logged, for the diagnostics panel; nil = the panel has no logs
	// NewManager builds the cluster engine; ContextIdle is filled from config.yaml.
	NewManager  func(kube.Options) (kube.Manager, error)
	KubeOptions kube.Options

	IdleCheck   time.Duration // default 30s
	ClientGrace time.Duration // default 60s
	// Ready, if set, is called once the Backend is listening and backend.json is written.
	Ready func(*Info)
}

// Serve runs the Backend until ctx is done or it has been idle (§3). It returns ErrLocked if
// another Backend holds the lock.
func Serve(ctx context.Context, o ServeOptions) error {
	log := o.Logger
	if log == nil {
		log = slog.Default()
	}
	if o.IdleCheck <= 0 {
		o.IdleCheck = 30 * time.Second
	}
	if o.ClientGrace <= 0 {
		o.ClientGrace = 60 * time.Second
	}
	dir := o.RuntimeDir
	if dir == "" {
		var err error
		if dir, err = RuntimeDir(); err != nil {
			return err
		}
	} else if err := ensureDir(dir); err != nil {
		return err
	}
	lock, err := AcquireLock(dir)
	if err != nil {
		return err
	}
	defer lock.Release()

	cfgDir := o.ConfigDir
	if cfgDir == "" {
		cfgDir = config.Dir()
	}
	cfg, err := config.Open(cfgDir, log, config.WithRelations(kube.RelationNames()))
	if cfg == nil {
		return err
	}
	if err != nil {
		log.Warn("config has errors; using defaults where invalid", "err", err)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if err := cfg.Watch(ctx); err != nil {
		log.Warn("config live reload disabled", "err", err)
	}

	kopts := o.KubeOptions
	kopts.ContextIdle = cfg.ContextIdleSeconds()
	if kopts.Logger == nil {
		kopts.Logger = log
	}
	kopts.Tasks = diag.NewTasks(time.Now)
	log.Info("kubeconfig", "sources", kube.ResolveSources(kopts).Describe())
	mgr, err := o.NewManager(kopts)
	if err != nil {
		return fmt.Errorf("kube manager: %w", err)
	}
	defer mgr.Close()

	token, err := newToken()
	if err != nil {
		return err
	}
	tcpLn, err := listenTCP(o.Port)
	if err != nil {
		return err
	}
	port := tcpLn.Addr().(*net.TCPAddr).Port
	if o.Port > 0 && port != o.Port {
		log.Warn("preferred port is not available; using a random one", "preferred", o.Port, "port", port)
	}
	sockPath := filepath.Join(dir, SocketFile)
	_ = os.Remove(sockPath) // stale socket: we hold the lock, so nobody else serves it
	sockLn, err := net.Listen("unix", sockPath)
	if err != nil {
		tcpLn.Close()
		return err
	}
	if err := restrictSocket(sockPath); err != nil {
		tcpLn.Close()
		sockLn.Close()
		return err
	}
	defer os.Remove(sockPath)

	srv := server.New(server.Options{
		Manager:  mgr,
		Config:   cfg,
		Static:   o.Static,
		Token:    token,
		Port:     port,
		Dev:      o.Dev,
		Version:  Version,
		Protocol: Protocol,
		Logger:   log,
		Tasks:    kopts.Tasks,
		Logs:     o.Logs,
		// Custom commands get the same kubeconfig as the engine (technical-specs §7.2).
		Kubeconfig: absPath(kopts.Kubeconfig),
	})
	// Streams end when baseCtx is cancelled, so Shutdown doesn't wait for them.
	baseCtx, cancelBase := context.WithCancel(context.Background())
	defer cancelBase()
	mk := func(h http.Handler) *http.Server {
		return &http.Server{Handler: h, BaseContext: func(net.Listener) context.Context { return baseCtx }, ReadHeaderTimeout: 10 * time.Second}
	}
	tcpSrv, sockSrv := mk(srv.Handler()), mk(srv.SocketHandler())
	errCh := make(chan error, 2)
	var wg sync.WaitGroup
	for _, p := range []struct {
		s  *http.Server
		ln net.Listener
	}{{tcpSrv, tcpLn}, {sockSrv, sockLn}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := p.s.Serve(p.ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errCh <- err
			}
		}()
	}

	src := kube.ResolveSources(kopts)
	info := &Info{PID: os.Getpid(), Port: port, Token: token, Version: Version, Started: time.Now().UTC(),
		Kubeconfig: src.Key(), KubeconfigDesc: src.Describe()}
	if err := WriteInfo(dir, info); err != nil {
		return err
	}
	defer removeInfoIfOurs(dir, info.PID)
	log.Info("ketui backend listening", "url", fmt.Sprintf("http://127.0.0.1:%d/", port), "socket", sockPath, "version", Version)
	if o.Ready != nil {
		o.Ready(info)
	}

	idle := func() bool {
		// A running port-forward keeps the Backend alive (it outlives browser tabs).
		return srv.Activity().Idle(o.ClientGrace) && len(mgr.ActiveContexts()) == 0 && srv.ActivePortForwards() == 0
	}
	var runErr error
	select {
	case <-ctx.Done():
		log.Info("shutting down", "reason", "signal")
	case runErr = <-errCh:
		log.Error("listener failed", "err", runErr)
	case <-waitIdle(ctx, o.IdleCheck, idle):
		log.Info("shutting down", "reason", "idle")
	}

	cancelBase()
	srv.Close() // ends every port-forward (listeners and tunnels)
	shCtx, shCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer shCancel()
	for _, s := range []*http.Server{tcpSrv, sockSrv} {
		if err := s.Shutdown(shCtx); err != nil {
			_ = s.Close()
		}
	}
	wg.Wait()
	return runErr
}

// waitIdle returns a channel that is closed the first time idle() holds at a check.
func waitIdle(ctx context.Context, every time.Duration, idle func() bool) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if idle() {
					close(done)
					return
				}
			}
		}
	}()
	return done
}

func listenTCP(port int) (net.Listener, error) {
	if port > 0 {
		if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
			return ln, nil
		}
	}
	return net.Listen("tcp", "127.0.0.1:0")
}

func newToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// absPath makes a non-empty path absolute (custom commands run in the home directory).
func absPath(p string) string {
	if p == "" {
		return ""
	}
	if a, err := filepath.Abs(p); err == nil {
		return a
	}
	return p
}
