package server

import (
	"context"
	"errors"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Errors returned by the protection checks (technical-specs §7).
var (
	errReadOnly             = errors.New("context is read-only")
	errConfirmationRequired = errors.New("confirmation required")
)

// mutation is implemented by every mutating request (Apply, Delete, Scale, Restart, Rollback…).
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

// protectionInterceptor checks every mutating unary request before its handler runs.
type protectionInterceptor struct{ s *Server }

func (i protectionInterceptor) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc {
	return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		if m, ok := req.Any().(mutation); ok {
			ref := m.GetRef()
			if ref == nil || ref.GetName() == "" || ref.GetContext() == "" {
				return nil, invalidArg("ref with context and name is required")
			}
			if err := i.s.checkProtection(ref.GetContext(), ref.GetName(), m.GetConfirmName()); err != nil {
				return nil, err
			}
		}
		return next(ctx, req)
	}
}

func (protectionInterceptor) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return next
}

func (protectionInterceptor) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	return next
}
