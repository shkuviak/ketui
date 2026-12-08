package server

import (
	"context"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
)

// WatchProblems streams the Problems view: the full ranked list at once, then again whenever it
// changes (see kube.Manager.WatchProblems). Activity is tracked by the HTTP middleware, like
// every other stream.
func (s *Server) WatchProblems(ctx context.Context, req *connect.Request[ketuiv1.WatchProblemsRequest], stream *connect.ServerStream[ketuiv1.WatchProblemsResponse]) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	ch, err := s.opts.Manager.WatchProblems(ctx, req.Msg)
	if err != nil {
		return toConnect(err)
	}
	return forward(ctx, ch, stream.Send)
}
