package server

import (
	"context"
	"errors"
	"net"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"ketui/internal/kube"
)

// toConnect maps an error (usually from the Kubernetes API) to a Connect error with the code from
// technical-specs §4.2. The API server's message is kept as is.
func toConnect(err error) error {
	if err == nil {
		return nil
	}
	var ce *connect.Error
	if errors.As(err, &ce) {
		return err
	}
	switch {
	case errors.Is(err, context.Canceled):
		return connect.NewError(connect.CodeCanceled, err)
	case errors.Is(err, context.DeadlineExceeded):
		return connect.NewError(connect.CodeDeadlineExceeded, err)
	case errors.Is(err, kube.ErrContextNotFound), errors.Is(err, kube.ErrKindNotFound):
		return connect.NewError(connect.CodeNotFound, err)
	case errors.Is(err, kube.ErrUnknownRelation), errors.Is(err, kube.ErrInvalidRequest):
		return connect.NewError(connect.CodeInvalidArgument, err)
	case errors.Is(err, kube.ErrClosed):
		return connect.NewError(connect.CodeUnavailable, err)
	case apierrors.IsForbidden(err):
		return connect.NewError(connect.CodePermissionDenied, err)
	case apierrors.IsUnauthorized(err):
		return connect.NewError(connect.CodeUnauthenticated, err)
	case apierrors.IsNotFound(err):
		return connect.NewError(connect.CodeNotFound, err)
	case apierrors.IsAlreadyExists(err):
		return connect.NewError(connect.CodeAlreadyExists, err)
	case apierrors.IsConflict(err):
		return connect.NewError(connect.CodeAborted, err)
	case apierrors.IsInvalid(err), apierrors.IsBadRequest(err), apierrors.IsMethodNotSupported(err):
		return connect.NewError(connect.CodeInvalidArgument, err)
	case apierrors.IsServiceUnavailable(err), apierrors.IsServerTimeout(err), apierrors.IsTimeout(err),
		apierrors.IsTooManyRequests(err), apierrors.IsInternalError(err):
		return connect.NewError(connect.CodeUnavailable, err)
	}
	var ne net.Error
	if errors.As(err, &ne) {
		return connect.NewError(connect.CodeUnavailable, err)
	}
	var oe *net.OpError
	if errors.As(err, &oe) {
		return connect.NewError(connect.CodeUnavailable, err)
	}
	return connect.NewError(connect.CodeUnknown, err)
}

func invalidArg(msg string) error {
	return connect.NewError(connect.CodeInvalidArgument, errors.New(msg))
}
