package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/transport/spdy"

	"ketui/internal/kube"
)

// PFTunnel is one live connection to a pod's port-forward endpoint. A port-forward session keeps
// its local listener across tunnels: when a tunnel is lost, a new one is dialled (possibly to
// another pod) and new local connections use it.
type PFTunnel interface {
	// Forward copies data between conn and the pod's remotePort until either side is done. The
	// returned error is the pod side's error for this connection (e.g. nothing listens on it).
	Forward(conn net.Conn, remotePort int32) error
	// Done is closed when the connection to the pod is lost.
	Done() <-chan struct{}
	Close() error
}

// PFDialer opens a tunnel to a pod (namespace/pod) of a Context.
type PFDialer func(ctx context.Context, cl *kube.Clients, namespace, pod string) (PFTunnel, error)

// spdyDialer dials the pod's portforward subresource over SPDY (client-go transport/spdy), like
// kubectl port-forward.
func spdyDialer(ctx context.Context, cl *kube.Clients, namespace, pod string) (PFTunnel, error) {
	if cl.Config == nil {
		return nil, errors.New("context has no REST config")
	}
	rt, upgrader, err := spdy.RoundTripperFor(cl.Config)
	if err != nil {
		return nil, err
	}
	u := cl.Typed.CoreV1().RESTClient().Post().Resource("pods").Namespace(namespace).Name(pod).SubResource("portforward").URL()
	d := spdy.NewDialer(upgrader, &http.Client{Transport: rt}, http.MethodPost, u)
	type result struct {
		conn  httpstream.Connection
		proto string
		err   error
	}
	ch := make(chan result, 1)
	go func() {
		c, p, err := d.Dial(portforward.PortForwardProtocolV1Name)
		ch <- result{c, p, err}
	}()
	select {
	case <-ctx.Done():
		go func() {
			if r := <-ch; r.conn != nil {
				r.conn.Close()
			}
		}()
		return nil, ctx.Err()
	case r := <-ch:
		if r.err != nil {
			return nil, fmt.Errorf("upgrading connection: %w", r.err)
		}
		if r.proto != portforward.PortForwardProtocolV1Name {
			r.conn.Close()
			return nil, fmt.Errorf("unable to negotiate protocol: client supports %q, server returned %q", portforward.PortForwardProtocolV1Name, r.proto)
		}
		t := &spdyTunnel{conn: r.conn, done: make(chan struct{})}
		go func() {
			<-r.conn.CloseChan()
			close(t.done)
		}()
		return t, nil
	}
}

type spdyTunnel struct {
	conn      httpstream.Connection
	done      chan struct{}
	requestID atomic.Int64
	closeOnce sync.Once
}

func (t *spdyTunnel) Done() <-chan struct{} { return t.done }

func (t *spdyTunnel) Close() error {
	var err error
	t.closeOnce.Do(func() { err = t.conn.Close() })
	return err
}

// Forward is client-go's PortForwarder.handleConnection (which is unexported): one error stream
// and one data stream per local connection, sharing a request id.
func (t *spdyTunnel) Forward(conn net.Conn, remotePort int32) error {
	defer conn.Close()
	id := t.requestID.Add(1) - 1
	headers := http.Header{}
	headers.Set(corev1.StreamType, corev1.StreamTypeError)
	headers.Set(corev1.PortHeader, strconv.Itoa(int(remotePort)))
	headers.Set(corev1.PortForwardRequestIDHeader, strconv.FormatInt(id, 10))
	errorStream, err := t.conn.CreateStream(headers)
	if err != nil {
		return fmt.Errorf("creating error stream: %w", err)
	}
	errorStream.Close() // we never write to it
	defer t.conn.RemoveStreams(errorStream)
	errorCh := make(chan error, 1)
	go func() {
		msg, err := io.ReadAll(errorStream)
		switch {
		case err != nil:
			errorCh <- fmt.Errorf("reading error stream: %w", err)
		case len(msg) > 0:
			errorCh <- errors.New(string(msg))
		default:
			errorCh <- nil
		}
	}()

	headers.Set(corev1.StreamType, corev1.StreamTypeData)
	dataStream, err := t.conn.CreateStream(headers)
	if err != nil {
		return fmt.Errorf("creating data stream: %w", err)
	}
	defer t.conn.RemoveStreams(dataStream)

	localErr := make(chan struct{})
	remoteDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(conn, dataStream)
		close(remoteDone)
	}()
	go func() {
		defer dataStream.Close()
		if _, err := io.Copy(dataStream, conn); err != nil && !isClosedErr(err) {
			close(localErr)
		}
	}()
	select {
	case <-remoteDone:
	case <-localErr:
	}
	_ = dataStream.Reset()
	return <-errorCh
}

func isClosedErr(err error) bool {
	return errors.Is(err, net.ErrClosed) || strings.Contains(strings.ToLower(err.Error()), "use of closed network connection")
}

// countingConn counts the bytes read from (local → pod) and written to (pod → local) a local
// connection.
type countingConn struct {
	net.Conn
	in, out *atomic.Int64
}

func (c countingConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.out.Add(int64(n))
	return n, err
}

func (c countingConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	c.in.Add(int64(n))
	return n, err
}
