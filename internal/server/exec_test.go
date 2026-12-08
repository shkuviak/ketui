package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"
)

// fakeExecutor echoes stdin lines to stdout; "exit N" ends with that exit code.
type fakeExecutor struct {
	mu      sync.Mutex
	req     ExecRequest
	resizes []remotecommand.TerminalSize
}

func (f *fakeExecutor) factory(req ExecRequest) (Executor, error) {
	f.mu.Lock()
	f.req = req
	f.mu.Unlock()
	return f, nil
}

func (f *fakeExecutor) StreamWithContext(ctx context.Context, o remotecommand.StreamOptions) error {
	if !o.Tty || o.Stderr != nil {
		return errors.New("expected tty without stderr")
	}
	go func() {
		for {
			sz := o.TerminalSizeQueue.Next()
			if sz == nil {
				return
			}
			f.mu.Lock()
			f.resizes = append(f.resizes, *sz)
			f.mu.Unlock()
		}
	}()
	sc := bufio.NewScanner(o.Stdin)
	for sc.Scan() {
		line := sc.Text()
		if code, ok := strings.CutPrefix(line, "exit "); ok {
			n := 0
			for _, c := range code {
				n = n*10 + int(c-'0')
			}
			return utilexec.CodeExitError{Err: errors.New("exit"), Code: n}
		}
		if _, err := o.Stdout.Write([]byte("echo:" + line)); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func dialExec(t *testing.T, h *harness, q url.Values, header http.Header) *websocket.Conn {
	t.Helper()
	u := "ws" + strings.TrimPrefix(h.http.URL, "http") + "/ws/exec?" + q.Encode()
	if header == nil {
		header = http.Header{}
	}
	header.Set("Authorization", "Bearer "+h.token)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{Subprotocols: []string{ExecSubprotocol}, HTTPHeader: header})
	if err != nil {
		t.Fatalf("dial: %v %v", err, resp)
	}
	if conn.Subprotocol() != ExecSubprotocol {
		t.Fatalf("subprotocol %q", conn.Subprotocol())
	}
	return conn
}

func readFrame(t *testing.T, conn *websocket.Conn) (byte, []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	typ, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if typ != websocket.MessageBinary || len(data) == 0 {
		t.Fatalf("bad frame %v %q", typ, data)
	}
	return data[0], data[1:]
}

func readStatus(t *testing.T, conn *websocket.Conn) ExecStatus {
	t.Helper()
	ch, payload := readFrame(t, conn)
	if ch != ChanStatus {
		t.Fatalf("expected status frame, got channel %d %q", ch, payload)
	}
	var st ExecStatus
	if err := json.Unmarshal(payload, &st); err != nil {
		t.Fatal(err)
	}
	return st
}

func expectClosed(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("expected normal closure, got %v", err)
	}
}

func send(t *testing.T, conn *websocket.Conn, ch byte, payload string) {
	t.Helper()
	if err := conn.Write(context.Background(), websocket.MessageBinary, append([]byte{ch}, payload...)); err != nil {
		t.Fatal(err)
	}
}

func TestExecSession(t *testing.T) {
	fe := &fakeExecutor{}
	h := newHarness(t, harnessOpts{exec: fe.factory, objs: []runtime.Object{testPod("api-1", "main", "side")}})
	conn := dialExec(t, h, url.Values{"context": {"dev"}, "namespace": {"default"}, "pod": {"api-1"}}, nil)
	defer conn.CloseNow()

	send(t, conn, ChanResize, `{"cols":120,"rows":40}`)
	send(t, conn, ChanStdin, "hello\n")
	if ch, p := readFrame(t, conn); ch != ChanStdout || string(p) != "echo:hello" {
		t.Fatalf("got %d %q", ch, p)
	}
	if h.srv.Activity().Open() == 0 {
		t.Fatal("an open WebSocket must count as a connected client")
	}
	send(t, conn, ChanStdin, "exit 3\n")
	if st := readStatus(t, conn); st.ExitCode != 3 || st.Error != "" {
		t.Fatalf("status %+v", st)
	}
	expectClosed(t, conn)

	fe.mu.Lock()
	defer fe.mu.Unlock()
	if fe.req.Container != "main" || fe.req.Pod != "api-1" || strings.Join(fe.req.Command, " ") != strings.Join(DefaultShell, " ") {
		t.Fatalf("request %+v", fe.req)
	}
	if len(fe.resizes) != 1 || fe.resizes[0].Width != 120 || fe.resizes[0].Height != 40 {
		t.Fatalf("resizes %v", fe.resizes)
	}
}

func TestExecCommandAndContainer(t *testing.T) {
	fe := &fakeExecutor{}
	h := newHarness(t, harnessOpts{exec: fe.factory})
	conn := dialExec(t, h, url.Values{"context": {"dev"}, "namespace": {"default"}, "pod": {"p"},
		"container": {"side"}, "cmd": {`["ls","-la"]`}}, nil)
	defer conn.CloseNow()
	send(t, conn, ChanStdin, "exit 0\n")
	if st := readStatus(t, conn); st.ExitCode != 0 {
		t.Fatalf("status %+v", st)
	}
	fe.mu.Lock()
	defer fe.mu.Unlock()
	if fe.req.Container != "side" || strings.Join(fe.req.Command, " ") != "ls -la" {
		t.Fatalf("request %+v", fe.req)
	}
}

func TestExecProtection(t *testing.T) {
	fe := &fakeExecutor{}
	h := newHarness(t, harnessOpts{exec: fe.factory, configYAML: protectionConfig, objs: []runtime.Object{testPod("api-1", "main")}})
	cases := []struct {
		ctx, confirm, wantErr string
	}{
		{"ro", "api-1", "context is read-only"},
		{"prod-eu", "", "confirmation required"},
		{"prod-eu", "nope", "confirmation required"},
	}
	for _, c := range cases {
		conn := dialExec(t, h, url.Values{"context": {c.ctx}, "namespace": {"default"}, "pod": {"api-1"}, "confirm": {c.confirm}}, nil)
		st := readStatus(t, conn)
		if st.Error != c.wantErr {
			t.Fatalf("%s/%q: status %+v", c.ctx, c.confirm, st)
		}
		expectClosed(t, conn)
	}
	// Confirmed: the session runs.
	conn := dialExec(t, h, url.Values{"context": {"prod-eu"}, "namespace": {"default"}, "pod": {"api-1"}, "confirm": {"api-1"}}, nil)
	defer conn.CloseNow()
	send(t, conn, ChanStdin, "exit 0\n")
	if st := readStatus(t, conn); st.ExitCode != 0 || st.Error != "" {
		t.Fatalf("status %+v", st)
	}
}

func TestExecSecurity(t *testing.T) {
	h := newHarness(t, harnessOpts{exec: (&fakeExecutor{}).factory})
	u := "ws" + strings.TrimPrefix(h.http.URL, "http") + "/ws/exec?context=dev&namespace=default&pod=p"
	ctx := context.Background()
	// No token.
	if _, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{Subprotocols: []string{ExecSubprotocol}}); err == nil || resp.StatusCode != 401 {
		t.Fatalf("expected 401, got %v", err)
	}
	// Foreign origin.
	hdr := http.Header{"Authorization": {"Bearer " + h.token}, "Origin": {"http://evil.example"}}
	if _, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{Subprotocols: []string{ExecSubprotocol}, HTTPHeader: hdr}); err == nil || resp.StatusCode != 403 {
		t.Fatalf("expected 403, got %v", err)
	}
}

func TestExecClientClose(t *testing.T) {
	fe := &fakeExecutor{}
	h := newHarness(t, harnessOpts{exec: fe.factory, objs: []runtime.Object{testPod("p", "main")}})
	conn := dialExec(t, h, url.Values{"context": {"dev"}, "namespace": {"default"}, "pod": {"p"}}, nil)
	send(t, conn, ChanStdin, "hi\n")
	readFrame(t, conn)
	_ = conn.Close(websocket.StatusNormalClosure, "")
	deadline := time.Now().Add(3 * time.Second)
	for h.srv.Activity().Open() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if h.srv.Activity().Open() != 0 {
		t.Fatal("session did not end when the client closed")
	}
}
