package server

import (
	"context"
	"errors"
	"fmt"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

// Errors returned by the protection checks (technical-specs §7).
var (
	errReadOnly             = errors.New("context is read-only")
	errConfirmationRequired = errors.New("confirmation required")
)

// mutation is implemented by every mutating request (Apply, Delete, Drain, RunCommand…), unary or
// streaming: having a confirm_name is what makes a request one.
type mutation interface {
	GetRef() *ketuiv1.ResourceRef
	GetConfirmName() string
}

// checkProtection enforces read-only and Protected Contexts before a mutation or exec.
func (s *Server) checkProtection(contextName, name, confirm string) error {
	if s.opts.Config == nil {
		return nil
	}
	protected, readOnly := s.opts.Config.Protection(contextName)
	if readOnly {
		return connect.NewError(connect.CodePermissionDenied, errReadOnly)
	}
	if protected && confirm != name {
		return connect.NewError(connect.CodeFailedPrecondition, errConfirmationRequired)
	}
	return nil
}

// protectionOf is what the pre-flight checks report: why nothing can change in the Context ("" = it can), or
// that a change must be confirmed.
func (s *Server) protectionOf(contextName string) (denied string, confirm bool) {
	if s.opts.Config == nil {
		return "", false
	}
	protected, readOnly := s.opts.Config.Protection(contextName)
	if readOnly {
		return errReadOnly.Error(), false
	}
	return "", protected
}

// guard refuses a request that would change what its Context protects.
func (s *Server) guard(msg any) error {
	m, ok := msg.(mutation)
	if !ok || !s.mutates(m) {
		return nil
	}
	ref := m.GetRef()
	if ref == nil || ref.GetName() == "" || ref.GetContext() == "" {
		return invalidArg("ref with context and name is required")
	}
	return s.checkProtection(ref.GetContext(), ref.GetName(), m.GetConfirmName())
}

// mutates: all do, except a custom command that says it doesn't (or that doesn't exist).
func (s *Server) mutates(m mutation) bool {
	run, ok := m.(*ketuiv1.RunCommandRequest)
	if !ok {
		return true
	}
	if s.opts.Config == nil {
		return false
	}
	cmd, ok := s.opts.Config.Command(run.GetCommandId())
	return ok && cmd.Mutating
}

// protectionInterceptor guards every request before its handler runs. Only exec, a plain WebSocket,
// checks its own.
type protectionInterceptor struct{ s *Server }

func (i protectionInterceptor) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc {
	return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		if err := i.s.guard(req.Any()); err != nil {
			return nil, err
		}
		return next(ctx, req)
	}
}

func (protectionInterceptor) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return next
}

func (i protectionInterceptor) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	return func(ctx context.Context, conn connect.StreamingHandlerConn) error {
		return next(ctx, guardedConn{conn, i.s})
	}
}

// guardedConn guards the requests that a streaming handler receives.
type guardedConn struct {
	connect.StreamingHandlerConn
	s *Server
}

func (c guardedConn) Receive(msg any) error {
	if err := c.StreamingHandlerConn.Receive(msg); err != nil {
		return err
	}
	return c.s.guard(msg)
}

// podDenied asks the cluster whether the user may create a subresource of a pod, such as exec: why not, or
// "". doing says what it is for ("exec into").
func podDenied(ctx context.Context, cl *kube.Clients, namespace, pod, subresource, doing string) (string, error) {
	ssar := &authorizationv1.SelfSubjectAccessReview{Spec: authorizationv1.SelfSubjectAccessReviewSpec{
		ResourceAttributes: &authorizationv1.ResourceAttributes{
			Namespace: namespace, Verb: "create", Resource: "pods", Subresource: subresource, Name: pod,
		},
	}}
	out, err := cl.Typed.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, ssar, metav1.CreateOptions{})
	if err != nil {
		return "", toConnect(err)
	}
	if out.Status.Allowed {
		return "", nil
	}
	reason := fmt.Sprintf("not allowed to %s pods in namespace %q (RBAC: create pods/%s)", doing, namespace, subresource)
	if out.Status.Reason != "" {
		reason += ": " + out.Status.Reason
	}
	return reason, nil
}
