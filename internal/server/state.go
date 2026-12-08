package server

import (
	"context"
	"errors"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/config"
)

var errNoConfig = connect.NewError(connect.CodeUnimplemented, errors.New("no config store"))

func (s *Server) GetState(context.Context, *connect.Request[ketuiv1.GetStateRequest]) (*connect.Response[ketuiv1.GetStateResponse], error) {
	if s.opts.Config == nil {
		return nil, errNoConfig
	}
	return connect.NewResponse(&ketuiv1.GetStateResponse{UiStateJson: s.opts.Config.UIState()}), nil
}

func (s *Server) SaveState(_ context.Context, req *connect.Request[ketuiv1.SaveStateRequest]) (*connect.Response[ketuiv1.SaveStateResponse], error) {
	if s.opts.Config == nil {
		return nil, errNoConfig
	}
	if err := s.opts.Config.SaveUIState(req.Msg.GetUiStateJson()); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&ketuiv1.SaveStateResponse{}), nil
}

func (s *Server) layouts() []*ketuiv1.Layout {
	if s.opts.Config == nil {
		return config.BuiltinLayouts()
	}
	return s.opts.Config.Layouts()
}

func (s *Server) GetLayouts(context.Context, *connect.Request[ketuiv1.GetLayoutsRequest]) (*connect.Response[ketuiv1.GetLayoutsResponse], error) {
	return connect.NewResponse(&ketuiv1.GetLayoutsResponse{Layouts: s.layouts()}), nil
}

func (s *Server) WatchLayouts(ctx context.Context, _ *connect.Request[ketuiv1.GetLayoutsRequest], stream *connect.ServerStream[ketuiv1.GetLayoutsResponse]) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var ch <-chan struct{}
	if s.opts.Config != nil {
		ch = s.opts.Config.Subscribe(ctx, config.TopicLayouts)
	}
	for {
		if err := stream.Send(&ketuiv1.GetLayoutsResponse{Layouts: s.layouts()}); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case _, ok := <-ch:
			if !ok {
				return nil
			}
		}
	}
}
