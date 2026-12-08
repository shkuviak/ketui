package server

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/coder/websocket"
)

// RPCSubprotocol is the WebSocket subprotocol of /ws/rpc (technical-specs §4.4, ADR 0003).
const RPCSubprotocol = "ketui.rpc.v1"

// Mux frame types: the first byte of every binary frame. Bytes 1-4 are the stream id (uint32,
// big-endian), the rest is the payload.
const (
	// client -> server
	MuxOpen   byte = 0x01 // JSON muxOpen; starts a stream
	MuxData   byte = 0x02 // request body bytes
	MuxEnd    byte = 0x03 // request body complete
	MuxCancel byte = 0x04 // abandon the stream; the server cancels its context

	// server -> client
	MuxHeaders  byte = 0x11 // JSON muxHeaders; exactly once, before any response DATA
	MuxRespData byte = 0x12 // response body bytes
	MuxRespEnd  byte = 0x13 // response complete; optional JSON {"trailers":{...}}
	MuxError    byte = 0x14 // the stream failed outside HTTP (refused, protocol error); UTF-8 message
)

const (
	muxHeaderLen = 5
	// MuxMaxStreams caps concurrently open streams per socket.
	MuxMaxStreams = 256
	// MuxMaxFrame caps the size of one frame in either direction (header included).
	MuxMaxFrame = 1 << 20
	// muxMaxBody caps the request body buffered for one stream.
	muxMaxBody = 32 << 20
	// muxChunk is the largest response payload sent in one DATA frame.
	muxChunk = 256 << 10
)

type muxOpen struct {
	Method  string              `json:"method"` // default POST
	Path    string              `json:"path"`   // e.g. /ketui.v1.ResourceService/Watch
	Headers map[string][]string `json:"headers"`
}

type muxHeaders struct {
	Status  int                 `json:"status"`
	Headers map[string][]string `json:"headers"`
}

type muxEnd struct {
	Trailers map[string][]string `json:"trailers,omitempty"`
}

func muxFrame(typ byte, id uint32, payload []byte) []byte {
	b := make([]byte, muxHeaderLen+len(payload))
	b[0] = typ
	binary.BigEndian.PutUint32(b[1:5], id)
	copy(b[muxHeaderLen:], payload)
	return b
}

// handleRPC serves /ws/rpc: every Connect call of a browser tab multiplexed over one WebSocket,
// so the tab's long-lived streams don't exhaust the browser's 6 HTTP/1.1 connections per host.
// Each stream is served by the same Connect handlers as plain HTTP requests.
func (s *Server) handleRPC(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	// Host, Origin and the session were already checked by the security middleware (and the unix
	// socket has none), so the library's own origin check is skipped.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:       []string{RPCSubprotocol},
		InsecureSkipVerify: true,
	})
	if err != nil {
		return // Accept already wrote the response
	}
	defer conn.CloseNow()
	if conn.Subprotocol() != RPCSubprotocol {
		_ = conn.Close(websocket.StatusPolicyViolation, "subprotocol "+RPCSubprotocol+" required")
		return
	}
	conn.SetReadLimit(MuxMaxFrame)

	ctx, cancel := context.WithCancel(r.Context())
	m := &muxConn{
		s:       s,
		conn:    conn,
		ctx:     ctx,
		cancel:  cancel,
		outer:   r,
		streams: map[uint32]*muxStream{},
	}
	err = m.readLoop()
	cancel()
	m.mu.Lock()
	for _, st := range m.streams {
		st.body.close(context.Canceled) // unblock handlers still reading a body
	}
	m.mu.Unlock()
	m.wg.Wait() // every stream's handler has returned (activity is accurate)
	if err != nil && websocket.CloseStatus(err) == -1 && ctx.Err() == nil {
		s.log.Debug("rpc socket closed", "err", err)
	}
}

type muxConn struct {
	s      *Server
	conn   *websocket.Conn
	ctx    context.Context
	cancel context.CancelFunc
	outer  *http.Request

	writeMu sync.Mutex // one frame at a time, in order

	mu      sync.Mutex
	streams map[uint32]*muxStream
	wg      sync.WaitGroup
}

// send writes one frame. A write error tears the socket down.
func (m *muxConn) send(typ byte, id uint32, payload []byte) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	if err := m.conn.Write(m.ctx, websocket.MessageBinary, muxFrame(typ, id, payload)); err != nil {
		m.cancel()
		return fmt.Errorf("rpc socket write: %w", err)
	}
	return nil
}

func (m *muxConn) sendError(id uint32, msg string) { _ = m.send(MuxError, id, []byte(msg)) }

func (m *muxConn) readLoop() error {
	for {
		typ, data, err := m.conn.Read(m.ctx)
		if err != nil {
			return err
		}
		if typ != websocket.MessageBinary || len(data) < muxHeaderLen {
			_ = m.conn.Close(websocket.StatusUnsupportedData, "binary mux frames expected")
			return errors.New("bad frame")
		}
		id := binary.BigEndian.Uint32(data[1:5])
		payload := data[muxHeaderLen:]
		switch data[0] {
		case MuxOpen:
			m.open(id, payload)
		case MuxData:
			if st := m.stream(id); st != nil {
				if err := st.body.write(payload); err != nil {
					st.fail(err.Error())
				}
			}
		case MuxEnd:
			if st := m.stream(id); st != nil {
				st.body.close(nil)
			}
		case MuxCancel:
			if st := m.stream(id); st != nil {
				st.cancel()
				st.body.close(context.Canceled)
			}
		default:
			_ = m.conn.Close(websocket.StatusUnsupportedData, fmt.Sprintf("unknown frame type %#x", data[0]))
			return errors.New("unknown frame type")
		}
	}
}

func (m *muxConn) stream(id uint32) *muxStream {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.streams[id]
}

func (m *muxConn) open(id uint32, payload []byte) {
	var o muxOpen
	if err := json.Unmarshal(payload, &o); err != nil {
		m.sendError(id, "bad OPEN frame: "+err.Error())
		return
	}
	if o.Method == "" {
		o.Method = http.MethodPost
	}
	// Only Connect methods: the socket must not tunnel into /ws/* (or itself).
	if !strings.HasPrefix(o.Path, "/ketui.v1.") || strings.ContainsAny(o.Path, "?#") {
		m.sendError(id, "path not allowed: "+o.Path)
		return
	}
	m.mu.Lock()
	if _, dup := m.streams[id]; dup {
		m.mu.Unlock()
		m.sendError(id, "duplicate stream id")
		return
	}
	if len(m.streams) >= MuxMaxStreams {
		m.mu.Unlock()
		m.sendError(id, "too many concurrent streams")
		return
	}
	ctx, cancel := context.WithCancel(m.ctx)
	st := &muxStream{m: m, id: id, cancel: cancel, body: newMuxBody()}
	m.streams[id] = st
	m.wg.Add(1)
	m.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, o.Method, o.Path, st.body)
	if err != nil {
		m.drop(st)
		m.wg.Done()
		cancel()
		m.sendError(id, err.Error())
		return
	}
	for k, vs := range o.Headers {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	req.Host = m.outer.Host
	req.RemoteAddr = m.outer.RemoteAddr
	req.RequestURI = o.Path
	req.ContentLength = -1
	go st.serve(req)
}

func (m *muxConn) drop(st *muxStream) {
	m.mu.Lock()
	delete(m.streams, st.id)
	m.mu.Unlock()
}

// muxStream is one tunnelled request; it is also its own http.ResponseWriter.
type muxStream struct {
	m      *muxConn
	id     uint32
	cancel context.CancelFunc
	body   *muxBody

	header      http.Header
	wroteHeader bool
	buf         []byte
	failed      atomic.Bool
	failOnce    sync.Once
}

func (st *muxStream) serve(req *http.Request) {
	end := st.m.s.activity.Begin() // each stream counts as an API request
	defer func() {
		st.m.drop(st)
		st.body.close(io.ErrClosedPipe)
		st.cancel()
		end()
		st.m.wg.Done()
	}()
	st.header = http.Header{}
	func() {
		defer func() {
			if p := recover(); p != nil && p != http.ErrAbortHandler {
				st.m.s.log.Error("rpc stream panicked", "path", req.URL.Path, "panic", p)
				st.fail("internal error")
			}
		}()
		st.m.s.api.ServeHTTP(st, req)
	}()
	if st.failed.Load() || req.Context().Err() != nil { // failed, cancelled or socket gone
		return
	}
	if !st.wroteHeader {
		st.WriteHeader(http.StatusOK)
	}
	if st.flush() != nil {
		return
	}
	var payload []byte
	if tr := trailers(st.header); len(tr) > 0 {
		payload, _ = json.Marshal(muxEnd{Trailers: tr})
	}
	_ = st.m.send(MuxRespEnd, st.id, payload)
}

// fail ends the stream with an ERROR frame (the handler's context is cancelled).
func (st *muxStream) fail(msg string) {
	st.failOnce.Do(func() {
		st.failed.Store(true)
		st.cancel()
		st.body.close(errors.New(msg))
		st.m.sendError(st.id, msg)
	})
}

// trailers collects the trailers a handler declared (Trailer header or http.TrailerPrefix).
func trailers(h http.Header) map[string][]string {
	out := map[string][]string{}
	for _, k := range h.Values("Trailer") {
		for _, name := range strings.Split(k, ",") {
			name = http.CanonicalHeaderKey(strings.TrimSpace(name))
			if v, ok := h[name]; ok && name != "" {
				out[name] = v
			}
		}
	}
	for k, v := range h {
		if strings.HasPrefix(k, http.TrailerPrefix) {
			out[http.CanonicalHeaderKey(strings.TrimPrefix(k, http.TrailerPrefix))] = v
		}
	}
	return out
}

func (st *muxStream) Header() http.Header { return st.header }

func (st *muxStream) WriteHeader(code int) {
	if st.wroteHeader {
		return
	}
	st.wroteHeader = true
	h := map[string][]string{}
	declared := map[string]bool{}
	for _, k := range st.header.Values("Trailer") {
		for _, name := range strings.Split(k, ",") {
			declared[http.CanonicalHeaderKey(strings.TrimSpace(name))] = true
		}
	}
	for k, v := range st.header {
		if k == "Trailer" || declared[k] || strings.HasPrefix(k, http.TrailerPrefix) {
			continue
		}
		h[k] = v
	}
	b, _ := json.Marshal(muxHeaders{Status: code, Headers: h})
	_ = st.m.send(MuxHeaders, st.id, b)
}

func (st *muxStream) Write(p []byte) (int, error) {
	if st.failed.Load() {
		return 0, errors.New("stream failed")
	}
	if err := st.m.ctx.Err(); err != nil {
		return 0, err
	}
	if !st.wroteHeader {
		st.WriteHeader(http.StatusOK)
	}
	st.buf = append(st.buf, p...)
	if len(st.buf) >= muxChunk {
		if err := st.flush(); err != nil {
			return 0, err
		}
	}
	return len(p), nil
}

// Flush implements http.Flusher: buffered body bytes go out as DATA frames.
func (st *muxStream) Flush() {
	if !st.wroteHeader {
		st.WriteHeader(http.StatusOK)
	}
	_ = st.flush()
}

func (st *muxStream) flush() error {
	for len(st.buf) > 0 {
		n := min(len(st.buf), muxChunk)
		if err := st.m.send(MuxRespData, st.id, st.buf[:n]); err != nil {
			return err
		}
		st.buf = st.buf[n:]
	}
	st.buf = nil
	return nil
}

// muxBody is a request body fed by DATA frames. Unlike io.Pipe its writes never block, so a
// handler that is slow to read its body cannot stall the socket's read loop (and other streams).
type muxBody struct {
	mu     sync.Mutex
	cond   *sync.Cond
	buf    []byte
	total  int
	err    error // set when the body is complete (io.EOF) or aborted
	closed bool
}

func newMuxBody() *muxBody {
	b := &muxBody{}
	b.cond = sync.NewCond(&b.mu)
	return b
}

func (b *muxBody) write(p []byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return nil // DATA after END/CANCEL: ignore
	}
	b.total += len(p)
	if b.total > muxMaxBody {
		return errors.New("request body too large")
	}
	b.buf = append(b.buf, p...)
	b.cond.Broadcast()
	return nil
}

// close ends the body: err nil means complete (readers get io.EOF after the buffered bytes).
func (b *muxBody) close(err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	b.closed = true
	if err == nil {
		err = io.EOF
	} else {
		b.buf = nil
	}
	b.err = err
	b.cond.Broadcast()
}

func (b *muxBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for len(b.buf) == 0 && !b.closed {
		b.cond.Wait()
	}
	if len(b.buf) > 0 {
		n := copy(p, b.buf)
		b.buf = b.buf[n:]
		return n, nil
	}
	return 0, b.err
}

func (b *muxBody) Close() error {
	b.close(io.ErrClosedPipe)
	return nil
}
