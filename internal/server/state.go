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

func (s *Server) layoutsResponse() *ketuiv1.GetLayoutsResponse {
	r := &ketuiv1.GetLayoutsResponse{Layouts: s.layouts()}
	if s.opts.Config != nil {
		r.LoadError = s.opts.Config.LayoutsError()
	}
	return r
}

func (s *Server) GetLayouts(context.Context, *connect.Request[ketuiv1.GetLayoutsRequest]) (*connect.Response[ketuiv1.GetLayoutsResponse], error) {
	return connect.NewResponse(s.layoutsResponse()), nil
}

func (s *Server) WatchLayouts(ctx context.Context, _ *connect.Request[ketuiv1.GetLayoutsRequest], stream *connect.ServerStream[ketuiv1.GetLayoutsResponse]) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var ch <-chan struct{}
	if s.opts.Config != nil {
		ch = s.opts.Config.Subscribe(ctx, config.TopicLayouts)
	}
	for {
		if err := stream.Send(s.layoutsResponse()); err != nil {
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

// layoutErr maps the config store's Layout errors to Connect codes.
func layoutErr(err error) error {
	var ve *config.ValidationError
	switch {
	case errors.As(err, &ve):
		return connect.NewError(connect.CodeInvalidArgument, err)
	case errors.Is(err, config.ErrPresetExists):
		return connect.NewError(connect.CodeAlreadyExists, err)
	case errors.Is(err, config.ErrBuiltinPreset), errors.Is(err, config.ErrLayoutsFileBroken):
		return connect.NewError(connect.CodeFailedPrecondition, err)
	case errors.Is(err, config.ErrPresetNotFound):
		return connect.NewError(connect.CodeNotFound, err)
	}
	return connect.NewError(connect.CodeInternal, err)
}

// SaveLayoutPreset writes a preset to layouts.yaml (local config, not a cluster mutation: no
// protection check). WatchLayouts subscribers get the new set.
func (s *Server) SaveLayoutPreset(_ context.Context, req *connect.Request[ketuiv1.SaveLayoutPresetRequest]) (*connect.Response[ketuiv1.SaveLayoutPresetResponse], error) {
	if s.opts.Config == nil {
		return nil, errNoConfig
	}
	if req.Msg.GetPreset() == nil {
		return nil, invalidArg("preset is required")
	}
	l, err := s.opts.Config.SaveLayoutPreset(req.Msg.GetKind(), req.Msg.GetPreset(), req.Msg.GetCreate())
	if err != nil {
		return nil, layoutErr(err)
	}
	return connect.NewResponse(&ketuiv1.SaveLayoutPresetResponse{Layout: l}), nil
}

// DeleteLayoutPreset removes a user preset, or the user's override of a built-in one.
func (s *Server) DeleteLayoutPreset(_ context.Context, req *connect.Request[ketuiv1.DeleteLayoutPresetRequest]) (*connect.Response[ketuiv1.DeleteLayoutPresetResponse], error) {
	if s.opts.Config == nil {
		return nil, errNoConfig
	}
	l, err := s.opts.Config.DeleteLayoutPreset(req.Msg.GetKind(), req.Msg.GetName())
	if err != nil {
		return nil, layoutErr(err)
	}
	return connect.NewResponse(&ketuiv1.DeleteLayoutPresetResponse{Layout: l}), nil
}
