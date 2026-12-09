package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/coder/websocket"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"

	"ketui/internal/kube"
)

// ExecSubprotocol is the WebSocket subprotocol of /ws/exec (technical-specs §4.3).
const ExecSubprotocol = "ketui.exec.v1"

// Exec frame channels: the first byte of every binary frame.
const (
	ChanStdin  byte = 0
	ChanStdout byte = 1
	ChanStatus byte = 3
	ChanResize byte = 4
)

// DefaultShell is run when the client sends no command: bash if present, otherwise sh.
var DefaultShell = []string{"/bin/sh", "-c", "command -v bash >/dev/null 2>&1 && exec bash || exec sh"}

// Executor runs one exec session; remotecommand.Executor satisfies it.
type Executor interface {
	StreamWithContext(ctx context.Context, opts remotecommand.StreamOptions) error
}

// ExecRequest describes one exec session.
type ExecRequest struct {
	Clients   *kube.Clients
	Namespace string
	Pod       string
	Container string
	Command   []string
	// Attach attaches to the container's own process (a debug container) instead of running Command.
	Attach bool
}

// ExecutorFactory builds the Executor for a session.
type ExecutorFactory func(req ExecRequest) (Executor, error)

// ExecStatus is the payload of a status frame.
type ExecStatus struct {
	ExitCode int    `json:"exitCode"`
	Error    string `json:"error,omitempty"`
}

// remoteExecutor uses the WebSocket executor, falling back to SPDY (like kubectl).
func remoteExecutor(req ExecRequest) (Executor, error) {
	if req.Clients.Config == nil {
		return nil, errors.New("context has no REST config")
	}
	r := req.Clients.Typed.CoreV1().RESTClient().Post().Resource("pods").Namespace(req.Namespace).Name(req.Pod)
	if req.Attach {
		r = r.SubResource("attach").VersionedParams(&corev1.PodAttachOptions{
			Container: req.Container,
			Stdin:     true,
			Stdout:    true,
			TTY:       true,
		}, scheme.ParameterCodec)
	} else {
		r = r.SubResource("exec").VersionedParams(&corev1.PodExecOptions{
			Container: req.Container,
			Command:   req.Command,
			Stdin:     true,
			Stdout:    true,
			TTY:       true,
		}, scheme.ParameterCodec)
	}
	u := r.URL()
	ws, err := remotecommand.NewWebSocketExecutor(req.Clients.Config, "GET", u.String())
	if err != nil {
		return nil, err
	}
	spdy, err := remotecommand.NewSPDYExecutor(req.Clients.Config, "POST", u)
	if err != nil {
		return nil, err
	}
	return remotecommand.NewFallbackExecutor(ws, spdy, func(err error) bool {
		return httpstream.IsUpgradeFailure(err) || httpstream.IsHTTPSProxyError(err)
	})
}

func (s *Server) handleExec(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	ctxName, ns, pod, container := q.Get("context"), q.Get("namespace"), q.Get("pod"), q.Get("container")
	if ctxName == "" || ns == "" || pod == "" {
		http.Error(w, "context, namespace and pod are required", http.StatusBadRequest)
		return
	}
	// Origin was already checked by the security middleware (and the unix socket has none).
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:       []string{ExecSubprotocol},
		InsecureSkipVerify: true,
	})
	if err != nil {
		return // Accept already wrote the response
	}
	defer conn.CloseNow()
	if conn.Subprotocol() != ExecSubprotocol {
		_ = conn.Close(websocket.StatusPolicyViolation, "subprotocol "+ExecSubprotocol+" required")
		return
	}
	conn.SetReadLimit(1 << 20)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	fail := func(msg string) {
		sendStatus(ctx, conn, ExecStatus{ExitCode: -1, Error: msg})
		_ = conn.Close(websocket.StatusNormalClosure, "")
	}

	if err := s.checkProtection(ctxName, pod, q.Get("confirm")); err != nil {
		fail(connectMessage(err))
		return
	}
	attach := q.Get("attach") == "1"
	if attach && container == "" {
		fail("attach needs a container")
		return
	}
	cmd := DefaultShell
	if raw := q.Get("cmd"); raw != "" {
		var c []string
		if err := json.Unmarshal([]byte(raw), &c); err != nil {
			fail("cmd must be a JSON array of strings")
			return
		}
		if len(c) > 0 {
			cmd = c
		}
	}
	cl, err := s.opts.Manager.Clients(ctxName)
	if err != nil {
		fail(err.Error())
		return
	}
	if container == "" {
		p, err := cl.Typed.CoreV1().Pods(ns).Get(ctx, pod, metav1.GetOptions{})
		if err != nil {
			fail(err.Error())
			return
		}
		container = defaultContainer(p)
	}
	if attach {
		// A throwaway debug pod (DebugService) is deleted when its session ends, however it ends.
		defer s.deleteThrowaway(cl, ns, pod)
	}
	ex, err := s.opts.NewExecutor(ExecRequest{Clients: cl, Namespace: ns, Pod: pod, Container: container, Command: cmd, Attach: attach})
	if err != nil {
		fail(err.Error())
		return
	}

	stdinR, stdinW := io.Pipe()
	sizes := &sizeQueue{ch: make(chan remotecommand.TerminalSize, 8), ctx: ctx}
	clientGone := make(chan struct{})
	go func() {
		defer close(clientGone)
		defer stdinW.Close()
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				cancel()
				return
			}
			if len(data) == 0 {
				continue
			}
			switch data[0] {
			case ChanStdin:
				if _, err := stdinW.Write(data[1:]); err != nil {
					return
				}
			case ChanResize:
				var sz struct {
					Cols uint16 `json:"cols"`
					Rows uint16 `json:"rows"`
				}
				if json.Unmarshal(data[1:], &sz) == nil && sz.Cols > 0 && sz.Rows > 0 {
					select {
					case sizes.ch <- remotecommand.TerminalSize{Width: sz.Cols, Height: sz.Rows}:
					case <-ctx.Done():
						return
					}
				}
			}
		}
	}()

	err = ex.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdin:             stdinR,
		Stdout:            &frameWriter{ctx: ctx, conn: conn, ch: ChanStdout},
		Tty:               true,
		TerminalSizeQueue: sizes,
	})
	_ = stdinR.Close()
	if ctx.Err() != nil {
		return // the client closed the socket
	}
	st := ExecStatus{}
	var ee utilexec.ExitError
	switch {
	case err == nil:
	case errors.As(err, &ee):
		st.ExitCode = ee.ExitStatus()
	default:
		st.ExitCode, st.Error = -1, err.Error()
	}
	sendStatus(ctx, conn, st)
	_ = conn.Close(websocket.StatusNormalClosure, "")
	cancel()
	<-clientGone
}

func connectMessage(err error) string {
	type msg interface{ Message() string }
	var m msg
	if errors.As(err, &m) {
		return m.Message()
	}
	return err.Error()
}

func sendStatus(ctx context.Context, conn *websocket.Conn, st ExecStatus) {
	b, _ := json.Marshal(st)
	_ = conn.Write(ctx, websocket.MessageBinary, append([]byte{ChanStatus}, b...))
}

// frameWriter sends each Write as one binary frame prefixed with its channel byte.
type frameWriter struct {
	ctx  context.Context
	conn *websocket.Conn
	ch   byte
}

func (f *frameWriter) Write(p []byte) (int, error) {
	buf := make([]byte, len(p)+1)
	buf[0] = f.ch
	copy(buf[1:], p)
	if err := f.conn.Write(f.ctx, websocket.MessageBinary, buf); err != nil {
		return 0, fmt.Errorf("websocket write: %w", err)
	}
	return len(p), nil
}

// sizeQueue feeds terminal resizes to remotecommand.
type sizeQueue struct {
	ch  chan remotecommand.TerminalSize
	ctx context.Context
}

func (q *sizeQueue) Next() *remotecommand.TerminalSize {
	select {
	case sz := <-q.ch:
		return &sz
	case <-q.ctx.Done():
		return nil
	}
}
