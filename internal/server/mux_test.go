package server

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	ketuiv1 "ketui/gen/ketui/v1"
)

type muxTestFrame struct {
	typ     byte
	payload []byte
}

// muxClient is a minimal /ws/rpc client: it demultiplexes server frames per stream id.
type muxClient struct {
	t    *testing.T
	conn *websocket.Conn
	mu   sync.Mutex
	subs map[uint32]chan muxTestFrame
	done chan struct{}
}

func dialMux(t *testing.T, h *harness) *muxClient {
	t.Helper()
	u := "ws" + strings.TrimPrefix(h.http.URL, "http") + "/ws/rpc"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{
		Subprotocols: []string{RPCSubprotocol},
		HTTPHeader:   http.Header{"Authorization": {"Bearer " + h.token}},
	})
	if err != nil {
		t.Fatalf("dial: %v %v", err, resp)
	}
	conn.SetReadLimit(4 << 20)
	c := &muxClient{t: t, conn: conn, subs: map[uint32]chan muxTestFrame{}, done: make(chan struct{})}
	go func() {
		defer close(c.done)
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			id := binary.BigEndian.Uint32(data[1:5])
			c.mu.Lock()
			ch := c.subs[id]
			c.mu.Unlock()
			if ch != nil {
				ch <- muxTestFrame{data[0], data[5:]}
			}
		}
	}()
	t.Cleanup(func() { conn.CloseNow() })
	return c
}

func (c *muxClient) send(typ byte, id uint32, payload []byte) {
	c.t.Helper()
	if err := c.conn.Write(context.Background(), websocket.MessageBinary, muxFrame(typ, id, payload)); err != nil {
		c.t.Fatal(err)
	}
}

// open starts a stream with a complete request body and returns its frame channel.
func (c *muxClient) open(id uint32, path, contentType string, body []byte) chan muxTestFrame {
	c.t.Helper()
	ch := make(chan muxTestFrame, 64)
	c.mu.Lock()
	c.subs[id] = ch
	c.mu.Unlock()
	o, _ := json.Marshal(muxOpen{Path: path, Headers: map[string][]string{
		"Content-Type": {contentType}, "Connect-Protocol-Version": {"1"},
	}})
	c.send(MuxOpen, id, o)
	// Split the body to exercise reassembly.
	for len(body) > 0 {
		n := min(len(body), 3)
		c.send(MuxData, id, body[:n])
		body = body[n:]
	}
	c.send(MuxEnd, id, nil)
	return ch
}

func next(t *testing.T, ch chan muxTestFrame) muxTestFrame {
	t.Helper()
	select {
	case f := <-ch:
		return f
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for a frame")
		return muxTestFrame{}
	}
}

func expectHeaders(t *testing.T, ch chan muxTestFrame, status int) muxHeaders {
	t.Helper()
	f := next(t, ch)
	if f.typ != MuxHeaders {
		t.Fatalf("expected HEADERS, got %#x %q", f.typ, f.payload)
	}
	var h muxHeaders
	if err := json.Unmarshal(f.payload, &h); err != nil {
		t.Fatal(err)
	}
	if h.Status != status {
		t.Fatalf("status %d, want %d (%v)", h.Status, status, h.Headers)
	}
	return h
}

func envelope(m proto.Message) []byte {
	b, _ := proto.Marshal(m)
	out := make([]byte, 5+len(b))
	binary.BigEndian.PutUint32(out[1:5], uint32(len(b)))
	copy(out[5:], b)
	return out
}

func waitOpen(t *testing.T, h *harness, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for h.srv.Activity().Open() != want && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := h.srv.Activity().Open(); got != want {
		t.Fatalf("activity open = %d, want %d", got, want)
	}
}

func hello(t *testing.T, c *muxClient, id uint32) *ketuiv1.HelloResponse {
	t.Helper()
	body, _ := proto.Marshal(&ketuiv1.HelloRequest{ClientVersion: "1.2.3"})
	ch := c.open(id, helloPath, "application/proto", body)
	expectHeaders(t, ch, 200)
	var data []byte
	for {
		f := next(t, ch)
		switch f.typ {
		case MuxRespData:
			data = append(data, f.payload...)
			continue
		case MuxRespEnd:
		default:
			t.Fatalf("unexpected frame %#x %q", f.typ, f.payload)
		}
		break
	}
	var res ketuiv1.HelloResponse
	if err := proto.Unmarshal(data, &res); err != nil {
		t.Fatal(err)
	}
	return &res
}

func TestMuxUnary(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := dialMux(t, h)
	res := hello(t, c, 1)
	if res.BackendVersion != "1.2.3" || !res.Compatible {
		t.Fatalf("hello: %v", res)
	}
	// Connect errors keep their HTTP status and JSON body.
	ch := c.open(2, "/ketui.v1.ResourceService/GetObject", "application/proto", nil)
	if hd := expectHeaders(t, ch, 400); !strings.HasPrefix(hd.Headers["Content-Type"][0], "application/json") {
		t.Fatalf("error headers %v", hd.Headers)
	}
}

func TestMuxServerStreamAndCancel(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := dialMux(t, h)
	waitOpen(t, h, 1) // the socket itself counts as a connected client
	ch := c.open(7, "/ketui.v1.ContextService/WatchContexts", "application/connect+proto", envelope(&ketuiv1.WatchContextsRequest{}))
	hd := expectHeaders(t, ch, 200)
	if hd.Headers["Content-Type"][0] != "application/connect+proto" {
		t.Fatalf("headers %v", hd.Headers)
	}
	var data []byte
	for len(data) < 5 || len(data) < 5+int(binary.BigEndian.Uint32(data[1:5])) {
		f := next(t, ch)
		if f.typ != MuxRespData {
			t.Fatalf("expected DATA, got %#x", f.typ)
		}
		data = append(data, f.payload...)
	}
	var msg ketuiv1.ListContextsResponse
	if err := proto.Unmarshal(data[5:5+binary.BigEndian.Uint32(data[1:5])], &msg); err != nil || len(msg.Contexts) != 3 {
		t.Fatalf("message %v %v", &msg, err)
	}
	waitOpen(t, h, 2) // socket + stream
	h.mgr.emitContexts()
	if f := next(t, ch); f.typ != MuxRespData {
		t.Fatalf("expected a second message, got %#x", f.typ)
	}
	c.send(MuxCancel, 7, nil)
	waitOpen(t, h, 1)
	// The socket is still usable.
	if res := hello(t, c, 8); res.BackendVersion != "1.2.3" {
		t.Fatalf("hello after cancel: %v", res)
	}
}

func TestMuxSocketCloseCancelsStreams(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := dialMux(t, h)
	for i := range uint32(5) {
		ch := c.open(i+1, "/ketui.v1.ContextService/WatchContexts", "application/connect+proto", envelope(&ketuiv1.WatchContextsRequest{}))
		expectHeaders(t, ch, 200)
	}
	waitOpen(t, h, 6)
	_ = c.conn.Close(websocket.StatusNormalClosure, "")
	waitOpen(t, h, 0)
}

func TestMuxManyConcurrentStreams(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := dialMux(t, h)
	const n = 40 // far beyond the browser's 6 HTTP/1.1 connections
	for i := range uint32(n) {
		ch := c.open(100+i, "/ketui.v1.ContextService/WatchContexts", "application/connect+proto", envelope(&ketuiv1.WatchContextsRequest{}))
		expectHeaders(t, ch, 200)
		if f := next(t, ch); f.typ != MuxRespData {
			t.Fatalf("stream %d: expected DATA, got %#x", i, f.typ)
		}
	}
	waitOpen(t, h, n+1)
	if res := hello(t, c, 1); !res.Compatible {
		t.Fatal("unary call while many streams are open")
	}
}

func TestMuxRefusals(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := dialMux(t, h)
	for i, p := range []string{"/ws/exec", "/ws/rpc", "/", "/healthz"} {
		ch := c.open(uint32(i+1), p, "application/proto", nil)
		if f := next(t, ch); f.typ != MuxError {
			t.Fatalf("%s: expected ERROR, got %#x %q", p, f.typ, f.payload)
		}
	}
	// Stream cap.
	for i := range uint32(MuxMaxStreams) {
		c.open(1000+i, "/ketui.v1.ContextService/WatchContexts", "application/connect+proto", envelope(&ketuiv1.WatchContextsRequest{}))
	}
	waitOpen(t, h, MuxMaxStreams+1)
	ch := c.open(5000, helloPath, "application/proto", nil)
	if f := next(t, ch); f.typ != MuxError || !strings.Contains(string(f.payload), "too many") {
		t.Fatalf("expected too-many-streams ERROR, got %#x %q", f.typ, f.payload)
	}
}

func TestMuxSecurity(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	u := "ws" + strings.TrimPrefix(h.http.URL, "http") + "/ws/rpc"
	ctx := context.Background()
	if _, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{Subprotocols: []string{RPCSubprotocol}}); err == nil || resp.StatusCode != 401 {
		t.Fatalf("expected 401, got %v", err)
	}
	hdr := http.Header{"Authorization": {"Bearer " + h.token}, "Origin": {"http://evil.example"}}
	if _, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{Subprotocols: []string{RPCSubprotocol}, HTTPHeader: hdr}); err == nil || resp.StatusCode != 403 {
		t.Fatalf("expected 403, got %v", err)
	}
	// Cookie auth with a same-origin Origin, as a browser does.
	id, _ := h.srv.sess.redeem(loginCode(t, h))
	hdr = http.Header{"Cookie": {SessionCookie + "=" + id}, "Origin": {h.http.URL}}
	conn, _, err := websocket.Dial(ctx, u, &websocket.DialOptions{Subprotocols: []string{RPCSubprotocol}, HTTPHeader: hdr})
	if err != nil {
		t.Fatalf("cookie dial: %v", err)
	}
	conn.CloseNow()
}
