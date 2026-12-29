// Package server is the Backend's HTTP surface: Connect handlers for every service, the exec
// WebSocket, the RPC multiplexing WebSocket (/ws/rpc), the embedded SPA, local security
// (Host/Origin/token) and Protected Context checks.
// Cluster work is delegated to a kube.Manager.
package server

import (
	"io/fs"
	"log/slog"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"

	"ketui/gen/ketui/v1/ketuiv1connect"
	"ketui/internal/config"
	"ketui/internal/diag"
	"ketui/internal/kube"
)

// Options configures a Server.
type Options struct {
	Manager kube.Manager
	Config  *config.Store
	// Static is the built SPA (index.html at its root). Nil serves a 404 for non-API paths.
	Static fs.FS
	// Token is the session token required on the TCP listener.
	Token string
	// Port is the TCP port, used for the Host/Origin checks.
	Port int
	// Dev additionally accepts the Vite dev server's origin and host (http://localhost:5173); requests
	// still need the token, which the Vite proxy adds.
	Dev bool
	// Version and Protocol are reported by SystemService.Hello.
	Version  string
	Protocol int32
	Logger   *slog.Logger
	// Tasks and Logs are what DiagnosticsService shows; nil = always empty.
	Tasks *diag.Tasks
	Logs  *diag.Logs

	// NewExecutor builds the exec executor; nil uses remotecommand (WebSocket, falling back to SPDY).
	NewExecutor ExecutorFactory
	// MetricsInterval is the metrics polling period; default 15s.
	MetricsInterval time.Duration
	// Now is the clock; default time.Now.
	Now func() time.Time

	// PortForwardDialer opens tunnels to pods; nil uses SPDY (client-go transport/spdy).
	PortForwardDialer PFDialer
	// PortForwardBackoff is the first reconnect delay of a port-forward (doubling up to 10s);
	// default 500ms.
	PortForwardBackoff time.Duration

	// Kubeconfig is the explicit kubeconfig file (--kubeconfig), passed to custom commands as
	// KUBECONFIG; "" gives them a temporary one-Context kubeconfig (Manager.ContextKubeconfig).
	Kubeconfig string
	// LookPath finds custom-command programs; nil uses exec.LookPath.
	LookPath func(string) (string, error)
}

// Server implements every Connect service of ketui.v1.
type Server struct {
	opts     Options
	log      *slog.Logger
	activity *Activity

	schemaMu    sync.Mutex
	schemaCache map[string]string // context|group|version|kind -> JSON schema

	pf   *pfRegistry // port-forward sessions (portforward.go)
	sess *sessions   // browser sign-in (sessions.go)

	api http.Handler // Connect handlers + /ws/exec, without security
}

// New builds a Server.
func New(opts Options) *Server {
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.NewExecutor == nil {
		opts.NewExecutor = remoteExecutor
	}
	if opts.MetricsInterval <= 0 {
		opts.MetricsInterval = 15 * time.Second
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Tasks == nil {
		opts.Tasks = diag.NewTasks(opts.Now)
	}
	if opts.Logs == nil {
		opts.Logs = diag.NewLogs()
	}
	if opts.PortForwardDialer == nil {
		opts.PortForwardDialer = spdyDialer
	}
	if opts.LookPath == nil {
		opts.LookPath = exec.LookPath
	}
	if opts.PortForwardBackoff <= 0 {
		opts.PortForwardBackoff = 500 * time.Millisecond
	}
	s := &Server{
		opts:        opts,
		log:         opts.Logger,
		activity:    NewActivity(opts.Now),
		schemaCache: map[string]string{},
		pf:          newPFRegistry(),
		sess:        newSessions(opts.Now),
	}
	s.api = s.buildAPI()
	return s
}

// Activity reports client activity, for idle shutdown.
func (s *Server) Activity() *Activity { return s.activity }

// SetPort sets the TCP port used by the Host/Origin checks (when it's only known after listening).
func (s *Server) SetPort(port int) { s.opts.Port = port }

func (s *Server) buildAPI() http.Handler {
	mux := http.NewServeMux()
	opts := []connect.HandlerOption{connect.WithInterceptors(protectionInterceptor{s: s})}
	mux.Handle(ketuiv1connect.NewSystemServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewContextServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewResourceServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewLogServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewMetricsServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewStateServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewPortForwardServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewCommandServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewNodeServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewCronJobServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewDebugServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewURLServiceHandler(s, opts...))
	mux.Handle(ketuiv1connect.NewDiagnosticsServiceHandler(s, opts...))
	mux.HandleFunc("/ws/exec", s.handleExec)
	mux.HandleFunc("/ws/rpc", s.handleRPC)
	return mux
}

// isAPIPath reports whether a path is served by Connect or the WebSocket endpoints.
func isAPIPath(p string) bool {
	return strings.HasPrefix(p, "/ketui.v1.") || strings.HasPrefix(p, "/ws/")
}

// Handler returns the handler for the TCP listener (with Host/Origin/token checks).
func (s *Server) Handler() http.Handler { return s.handler(false) }

// SocketHandler returns the handler for the unix socket (no token; filesystem permissions
// protect it).
func (s *Server) SocketHandler() http.Handler { return s.handler(true) }

func (s *Server) handler(trusted bool) http.Handler {
	static := s.staticHandler()
	api := s.activity.Track(s.api)
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/healthz":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("ok"))
		case isAPIPath(r.URL.Path):
			api.ServeHTTP(w, r)
		default:
			static.ServeHTTP(w, r)
		}
	})
	if trusted {
		return withTrusted(inner)
	}
	return &security{
		token: s.opts.Token,
		sess:  s.sess,
		port:  func() int { return s.opts.Port },
		dev:   s.opts.Dev,
		next:  inner,
	}
}
