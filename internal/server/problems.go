package server

import (
	"context"
	"errors"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
)

// WatchProblems streams the Problems view. Placeholder until implemented.
func (s *Server) WatchProblems(ctx context.Context, req *connect.Request[ketuiv1.WatchProblemsRequest], stream *connect.ServerStream[ketuiv1.WatchProblemsResponse]) error {
	return connect.NewError(connect.CodeUnimplemented, errors.New("problems: not implemented yet"))
}
