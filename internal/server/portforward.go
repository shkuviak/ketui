package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/watch"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

// Port-forwards (technical-specs §7.1). The Backend owns the sessions: each one keeps a local
// listener on 127.0.0.1 and a tunnel (PFTunnel) to one pod. A lost tunnel is re-dialled after
// re-resolving the target (Service / workload), or ends the session as FAILED (Pod target).

const (
	pfAcceptWait   = 10 * time.Second // a local connection waits this long for a tunnel while reconnecting
	pfMaxBackoff   = 10 * time.Second
	pfStatsEvery   = time.Second // traffic counters are pushed at most this often
	pfPodRecheck   = 2 * time.Second
	pfStartTimeout = 30 * time.Second
)

// pfRegistry holds every port-forward of the Backend.
type pfRegistry struct {
	mu       sync.Mutex
	sessions []*pfSession // oldest first
	subs     map[chan struct{}]struct{}
	closed   bool
}

func newPFRegistry() *pfRegistry {
	return &pfRegistry{subs: map[chan struct{}]struct{}{}}
}

// notify wakes every WatchPortForwards stream.
func (r *pfRegistry) notify() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for ch := range r.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (r *pfRegistry) subscribe() (chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	r.mu.Lock()
	r.subs[ch] = struct{}{}
	r.mu.Unlock()
	return ch, func() {
		r.mu.Lock()
		delete(r.subs, ch)
		r.mu.Unlock()
	}
}

func (r *pfRegistry) add(s *pfSession) error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return connect.NewError(connect.CodeUnavailable, errors.New("backend is shutting down"))
	}
	r.sessions = append(r.sessions, s)
	r.mu.Unlock()
	r.notify()
	return nil
}

func (r *pfRegistry) remove(id string) *pfSession {
	r.mu.Lock()
	var found *pfSession
	for i, s := range r.sessions {
		if s.id == id {
			found = s
			r.sessions = append(r.sessions[:i:i], r.sessions[i+1:]...)
			break
		}
	}
	r.mu.Unlock()
	if found != nil {
		r.notify()
	}
	return found
}

func (r *pfRegistry) list(contextName string) []*ketuiv1.PortForward {
	r.mu.Lock()
	ss := append([]*pfSession(nil), r.sessions...)
	r.mu.Unlock()
	out := make([]*ketuiv1.PortForward, 0, len(ss))
	for _, s := range ss {
		if contextName == "" || s.target.GetContext() == contextName {
			out = append(out, s.snapshot())
		}
	}
	return out
}

// active counts the sessions that are not FAILED (they keep the Backend from idling out).
func (r *pfRegistry) active() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, s := range r.sessions {
		if s.getState() != ketuiv1.PortForward_STATE_FAILED {
			n++
		}
	}
	return n
}

// closeAll stops every session; later Starts are refused.
func (r *pfRegistry) closeAll() {
	r.mu.Lock()
	ss := r.sessions
	r.sessions = nil
	r.closed = true
	r.mu.Unlock()
	for _, s := range ss {
		s.stop()
	}
	r.notify()
}

// pfSession is one port-forward.
type pfSession struct {
	id      string
	target  *ketuiv1.ResourceRef
	kind    pfKind
	spec    pfPortSpec
	ln      net.Listener
	local   int32
	started time.Time
	srv     *Server
	cl      *kube.Clients
	reg     *pfRegistry

	ctx    context.Context
	cancel context.CancelFunc

	mu          sync.Mutex
	state       ketuiv1.PortForward_State
	pod         string
	remotePort  int32
	servicePort int32
	portName    string
	errMsg      string
	tunnel      PFTunnel
	tunnelReady chan struct{} // closed once `tunnel` is set; replaced when it's cleared

	conns, bytesIn, bytesOut atomic.Int64
}

func newPFID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "pf-" + hex.EncodeToString(b)
}

func (s *pfSession) getState() ketuiv1.PortForward_State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

func (s *pfSession) snapshot() *ketuiv1.PortForward {
	s.mu.Lock()
	defer s.mu.Unlock()
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(int(s.local)))
	return &ketuiv1.PortForward{
		Id:          s.id,
		Target:      s.target,
		Pod:         s.pod,
		RemotePort:  s.remotePort,
		ServicePort: s.servicePort,
		PortName:    s.portName,
		LocalPort:   s.local,
		Address:     addr,
		Url:         "http://" + addr,
		State:       s.state,
		Error:       s.errMsg,
		Started:     timestamppb.New(s.started),
		Connections: s.conns.Load(),
		BytesIn:     s.bytesIn.Load(),
		BytesOut:    s.bytesOut.Load(),
	}
}

// set updates the state (and pushes the list).
func (s *pfSession) set(fn func()) {
	s.mu.Lock()
	fn()
	s.mu.Unlock()
	s.reg.notify()
}

func (s *pfSession) useTunnel(t PFTunnel, r *pfResolved) {
	s.set(func() {
		s.tunnel = t
		s.pod = r.pod.Name
		s.remotePort = r.remotePort
		s.portName = r.portName
		s.servicePort = r.servicePort
		s.state = ketuiv1.PortForward_STATE_ACTIVE
		s.errMsg = ""
		close(s.tunnelReady)
	})
}

func (s *pfSession) dropTunnel() PFTunnel {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.tunnel
	if t != nil {
		s.tunnel = nil
		s.tunnelReady = make(chan struct{})
	}
	return t
}

// stop ends the session: listener, tunnel and goroutines.
func (s *pfSession) stop() {
	s.cancel()
	_ = s.ln.Close()
	if t := s.dropTunnel(); t != nil {
		_ = t.Close()
	}
	s.mu.Lock()
	if s.state != ketuiv1.PortForward_STATE_FAILED {
		s.state = ketuiv1.PortForward_STATE_STOPPED
	}
	s.mu.Unlock()
}

// currentTunnel waits (up to pfAcceptWait) for a tunnel, e.g. while reconnecting.
func (s *pfSession) currentTunnel() (PFTunnel, int32) {
	timer := time.NewTimer(pfAcceptWait)
	defer timer.Stop()
	for {
		s.mu.Lock()
		t, port, ready := s.tunnel, s.remotePort, s.tunnelReady
		s.mu.Unlock()
		if t != nil {
			return t, port
		}
		select {
		case <-ready:
		case <-s.ctx.Done():
			return nil, 0
		case <-timer.C:
			return nil, 0
		}
	}
}

func (s *pfSession) acceptLoop() {
	for {
		conn, err := s.ln.Accept()
		if err != nil {
			return
		}
		go s.handle(conn)
	}
}

func (s *pfSession) handle(conn net.Conn) {
	t, port := s.currentTunnel()
	if t == nil {
		_ = conn.Close()
		return
	}
	s.conns.Add(1)
	err := t.Forward(countingConn{Conn: conn, in: &s.bytesIn, out: &s.bytesOut}, port)
	if s.ctx.Err() != nil {
		return
	}
	s.mu.Lock()
	cur, prev := s.tunnel == t, s.errMsg
	s.mu.Unlock()
	switch {
	case err != nil && cur:
		msg := err.Error()
		s.set(func() { s.errMsg = msg })
	case err == nil && cur && prev != "":
		// A connection went through: the last connection error no longer applies.
		s.set(func() {
			if s.state == ketuiv1.PortForward_STATE_ACTIVE {
				s.errMsg = ""
			}
		})
	}
}

// run supervises the tunnel: on loss, a Pod target fails; a Service / workload target is
// re-resolved and re-dialled with backoff, keeping the same local port.
func (s *pfSession) run(t PFTunnel, r *pfResolved) {
	for {
		reason := s.waitLost(t, r.pod)
		if s.ctx.Err() != nil {
			return
		}
		if t := s.dropTunnel(); t != nil {
			_ = t.Close()
		}
		if s.kind == pfPod {
			s.set(func() {
				s.state = ketuiv1.PortForward_STATE_FAILED
				s.errMsg = reason
			})
			_ = s.ln.Close()
			s.cancel()
			return
		}
		s.set(func() {
			s.state = ketuiv1.PortForward_STATE_RECONNECTING
			s.errMsg = reason
		})
		var ok bool
		t, r, ok = s.reconnect()
		if !ok {
			return
		}
		s.useTunnel(t, r)
	}
}

// reconnect re-resolves and re-dials until it works or the session stops.
func (s *pfSession) reconnect() (PFTunnel, *pfResolved, bool) {
	delay := s.srv.opts.PortForwardBackoff
	for attempt := 0; ; attempt++ {
		select {
		case <-s.ctx.Done():
			return nil, nil, false
		case <-time.After(delay):
		}
		delay = min(delay*2, pfMaxBackoff)
		r, err := s.srv.pfResolve(s.ctx, s.cl, s.target, s.kind, s.spec)
		if err == nil {
			var t PFTunnel
			t, err = s.srv.opts.PortForwardDialer(s.ctx, s.cl, s.target.GetNamespace(), r.pod.Name)
			if err == nil {
				if s.ctx.Err() != nil {
					_ = t.Close()
					return nil, nil, false
				}
				return t, r, true
			}
		}
		if s.ctx.Err() != nil {
			return nil, nil, false
		}
		msg := connectMessage(toConnect(err))
		s.set(func() { s.errMsg = msg })
	}
}

// waitLost blocks until the tunnel is lost or the pod goes away, and says why.
func (s *pfSession) waitLost(t PFTunnel, pod *corev1.Pod) string {
	ctx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	gone := make(chan string, 1)
	go s.watchPod(ctx, pod, gone)
	select {
	case <-s.ctx.Done():
		return ""
	case <-t.Done():
		return fmt.Sprintf("lost connection to pod %q", pod.Name)
	case reason := <-gone:
		return reason
	}
}

// podGoneReason says why a pod can no longer be forwarded to ("" = still fine).
func podGoneReason(p *corev1.Pod) string {
	switch {
	case p.DeletionTimestamp != nil:
		return fmt.Sprintf("pod %q is terminating", p.Name)
	case p.Status.Phase != corev1.PodRunning:
		return fmt.Sprintf("pod %q is no longer running (phase %s)", p.Name, p.Status.Phase)
	}
	return ""
}

// watchPod watches one pod (by name and uid) and reports when it is deleted, terminating, replaced
// or no longer running. A dropped watch is re-established after a live GET.
func (s *pfSession) watchPod(ctx context.Context, pod *corev1.Pod, gone chan<- string) {
	pods := s.cl.Typed.CoreV1().Pods(pod.Namespace)
	report := func(reason string) {
		select {
		case gone <- reason:
		default:
		}
	}
	check := func() bool {
		p, err := pods.Get(ctx, pod.Name, metav1.GetOptions{})
		switch {
		case apierrors.IsNotFound(err):
			report(fmt.Sprintf("pod %q was deleted", pod.Name))
			return true
		case err != nil:
			return false
		case p.UID != pod.UID:
			report(fmt.Sprintf("pod %q was replaced", pod.Name))
			return true
		}
		if r := podGoneReason(p); r != "" {
			report(r)
			return true
		}
		return false
	}
	for ctx.Err() == nil {
		w, err := pods.Watch(ctx, metav1.ListOptions{FieldSelector: fields.OneTermEqualSelector("metadata.name", pod.Name).String()})
		// The pod may have changed before the watch started.
		if check() {
			if w != nil {
				w.Stop()
			}
			return
		}
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(pfPodRecheck):
			}
			continue
		}
		for ev := range w.ResultChan() {
			p, ok := ev.Object.(*corev1.Pod)
			if !ok || p.Name != pod.Name {
				continue
			}
			if ev.Type == watch.Deleted {
				report(fmt.Sprintf("pod %q was deleted", pod.Name))
				w.Stop()
				return
			}
			if p.UID != pod.UID {
				report(fmt.Sprintf("pod %q was replaced", pod.Name))
				w.Stop()
				return
			}
			if r := podGoneReason(p); r != "" {
				report(r)
				w.Stop()
				return
			}
		}
		w.Stop()
		select {
		case <-ctx.Done():
			return
		case <-time.After(pfPodRecheck):
		}
	}
}

// ---------- handlers ----------

// pfTarget validates a port-forward ref.
func pfTarget(ref *ketuiv1.ResourceRef) (pfKind, error) {
	if ref == nil || ref.GetContext() == "" || ref.GetNamespace() == "" || ref.GetName() == "" {
		return 0, invalidArg("ref with context, namespace and name is required")
	}
	return pfKindOf(ref.GetKind())
}

// pfAllowed checks RBAC `create pods/portforward` with a SelfSubjectAccessReview ("" = allowed).
func pfAllowed(ctx context.Context, cl *kube.Clients, namespace, pod string) (string, error) {
	ssar := &authorizationv1.SelfSubjectAccessReview{Spec: authorizationv1.SelfSubjectAccessReviewSpec{
		ResourceAttributes: &authorizationv1.ResourceAttributes{
			Namespace:   namespace,
			Verb:        "create",
			Resource:    "pods",
			Subresource: "portforward",
			Name:        pod,
		},
	}}
	out, err := cl.Typed.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, ssar, metav1.CreateOptions{})
	if err != nil {
		return "", toConnect(err)
	}
	if !out.Status.Allowed {
		reason := fmt.Sprintf("not allowed to port-forward to pods in namespace %q (RBAC: create pods/portforward)", namespace)
		if out.Status.Reason != "" {
			reason += ": " + out.Status.Reason
		}
		return reason, nil
	}
	return "", nil
}

// CheckPortForward is the dialog's pre-flight. Read-only: it reports protection instead of
// enforcing it.
func (s *Server) CheckPortForward(ctx context.Context, req *connect.Request[ketuiv1.CheckPortForwardRequest]) (*connect.Response[ketuiv1.CheckPortForwardResponse], error) {
	ref := req.Msg.GetRef()
	kind, err := pfTarget(ref)
	if err != nil {
		return nil, err
	}
	res := &ketuiv1.CheckPortForwardResponse{}
	deny := func(reason string) (*connect.Response[ketuiv1.CheckPortForwardResponse], error) {
		res.Allowed, res.Reason = false, reason
		return connect.NewResponse(res), nil
	}
	if s.opts.Config != nil {
		protected, readOnly := s.opts.Config.Protection(ref.GetContext())
		if readOnly {
			return deny(errReadOnly.Error())
		}
		res.NeedsConfirmation = protected
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	// Resolve with the first TCP port, just to preview the pod (and resolve named target ports).
	var pod *corev1.Pod
	resolveErr := ""
	ports, err := s.pfPorts(ctx, cl, ref, kind, nil)
	switch {
	case apierrors.IsNotFound(err):
		return deny(fmt.Sprintf("%s %q not found", ref.GetKind().GetKind(), ref.GetName()))
	case apierrors.IsForbidden(err):
		return deny(connectMessage(toConnect(err)))
	case err != nil:
		return nil, toConnect(err)
	}
	spec := pfPortSpec{number: 1}
	for _, p := range ports {
		if p.Protocol == "TCP" {
			spec = pfPortSpec{number: p.Port}
			break
		}
	}
	if r, err := s.pfResolve(ctx, cl, ref, kind, spec); err == nil {
		pod = r.pod
		res.Pod = pod.Name
	} else {
		resolveErr = connectMessage(err)
	}
	if kind == pfService && pod != nil {
		if ports, err = s.pfPorts(ctx, cl, ref, kind, pod); err != nil {
			return nil, toConnect(err)
		}
	}
	res.Ports = ports
	if resolveErr != "" {
		return deny(resolveErr)
	}
	reason, err := pfAllowed(ctx, cl, ref.GetNamespace(), res.Pod)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		return deny(reason)
	}
	res.Allowed = true
	return connect.NewResponse(res), nil
}

// StartPortForward starts a session (protection was checked by the interceptor: the request has
// ref + confirm_name). It returns once the first tunnel is up.
func (s *Server) StartPortForward(ctx context.Context, req *connect.Request[ketuiv1.StartPortForwardRequest]) (*connect.Response[ketuiv1.PortForward], error) {
	ref := req.Msg.GetRef()
	kind, err := pfTarget(ref)
	if err != nil {
		return nil, err
	}
	spec := pfPortSpec{number: req.Msg.GetRemotePort(), name: req.Msg.GetRemotePortName()}
	if spec.number < 0 || spec.number > 65535 || (spec.number == 0 && spec.name == "") {
		return nil, invalidArg("remote_port (1-65535) or remote_port_name is required")
	}
	local := req.Msg.GetLocalPort()
	if local < 0 || local > 65535 {
		return nil, invalidArg("local_port must be 0-65535")
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	ctx, cancelStart := context.WithTimeout(ctx, pfStartTimeout)
	defer cancelStart()
	r, err := s.pfResolve(ctx, cl, ref, kind, spec)
	if err != nil {
		return nil, err
	}
	reason, err := pfAllowed(ctx, cl, ref.GetNamespace(), r.pod.Name)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New(reason))
	}

	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(local))))
	if err != nil {
		if errors.Is(err, syscall.EADDRINUSE) {
			return nil, failedPrecondition(fmt.Sprintf("local port %d is already in use", local))
		}
		if errors.Is(err, syscall.EACCES) {
			return nil, failedPrecondition(fmt.Sprintf("local port %d needs privileges: pick a port ≥ 1024", local))
		}
		return nil, connect.NewError(connect.CodeFailedPrecondition, err)
	}
	sctx, cancel := context.WithCancel(context.Background())
	sess := &pfSession{
		id:          newPFID(),
		target:      proto.Clone(ref).(*ketuiv1.ResourceRef),
		kind:        kind,
		spec:        spec,
		ln:          ln,
		local:       int32(ln.Addr().(*net.TCPAddr).Port),
		started:     s.opts.Now(),
		srv:         s,
		cl:          cl,
		reg:         s.pf,
		ctx:         sctx,
		cancel:      cancel,
		state:       ketuiv1.PortForward_STATE_STARTING,
		tunnelReady: make(chan struct{}),
	}
	sess.target.Uid = ""
	t, err := s.opts.PortForwardDialer(ctx, cl, ref.GetNamespace(), r.pod.Name)
	if err != nil {
		cancel()
		_ = ln.Close()
		return nil, connect.NewError(connect.CodeUnavailable, fmt.Errorf("connecting to pod %q: %w", r.pod.Name, err))
	}
	sess.useTunnel(t, r)
	if err := s.pf.add(sess); err != nil {
		sess.stop()
		return nil, err
	}
	go sess.acceptLoop()
	go sess.run(t, r)
	s.log.Info("port-forward started", "id", sess.id, "context", ref.GetContext(), "target", ref.GetKind().GetKind()+"/"+ref.GetName(), "pod", r.pod.Name, "local", sess.local, "remote", r.remotePort)
	return connect.NewResponse(sess.snapshot()), nil
}

// StopPortForward stops a session and removes it from the list. Stopping changes nothing in the
// cluster, so it is allowed in read-only Contexts and needs no confirmation.
func (s *Server) StopPortForward(_ context.Context, req *connect.Request[ketuiv1.StopPortForwardRequest]) (*connect.Response[ketuiv1.StopPortForwardResponse], error) {
	sess := s.pf.remove(req.Msg.GetId())
	if sess == nil {
		return nil, notFound(fmt.Sprintf("port-forward %q not found", req.Msg.GetId()))
	}
	sess.stop()
	s.log.Info("port-forward stopped", "id", sess.id)
	return connect.NewResponse(&ketuiv1.StopPortForwardResponse{}), nil
}

// WatchPortForwards sends the full list at once, then whenever it changes; traffic counters are
// picked up at most once per pfStatsEvery.
func (s *Server) WatchPortForwards(ctx context.Context, req *connect.Request[ketuiv1.WatchPortForwardsRequest], stream *connect.ServerStream[ketuiv1.WatchPortForwardsResponse]) error {
	wake, unsub := s.pf.subscribe()
	defer unsub()
	tick := time.NewTicker(pfStatsEvery)
	defer tick.Stop()
	var last *ketuiv1.WatchPortForwardsResponse
	for {
		cur := &ketuiv1.WatchPortForwardsResponse{PortForwards: s.pf.list(req.Msg.GetContext())}
		if last == nil || !proto.Equal(cur, last) {
			if err := stream.Send(cur); err != nil {
				return err
			}
			last = cur
		}
		select {
		case <-ctx.Done():
			return nil
		case <-wake:
		case <-tick.C:
		}
	}
}

// ActivePortForwards counts the port-forwards that are not FAILED: while there is one, the
// Backend doesn't shut down for idleness.
func (s *Server) ActivePortForwards() int { return s.pf.active() }

// Close stops every port-forward (on Backend shutdown).
func (s *Server) Close() { s.pf.closeAll() }
