package server

import (
	"context"
	"errors"
	"regexp"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/config"
)

// contexts returns the Manager's Contexts with the user's settings merged in from config.
func (s *Server) contexts() []*ketuiv1.ContextInfo {
	in := s.opts.Manager.Contexts()
	out := make([]*ketuiv1.ContextInfo, 0, len(in))
	for _, c := range in {
		c = proto.Clone(c).(*ketuiv1.ContextInfo)
		s.addSettings(c)
		out = append(out, c)
	}
	return out
}

func (s *Server) addSettings(c *ketuiv1.ContextInfo) {
	if s.opts.Config == nil {
		return
	}
	c.Protected, c.ReadOnly = s.opts.Config.Protection(c.Name)
	c.Accent = s.opts.Config.Accent(c.Name)
}

func (s *Server) contextList() *ketuiv1.ListContextsResponse {
	res := &ketuiv1.ListContextsResponse{Contexts: s.contexts()}
	if s.opts.Config != nil {
		res.ProtectPattern = s.opts.Config.ProtectPattern()
		res.SettingsError = s.opts.Config.ConfigError()
	}
	return res
}

func (s *Server) ListContexts(context.Context, *connect.Request[ketuiv1.ListContextsRequest]) (*connect.Response[ketuiv1.ListContextsResponse], error) {
	return connect.NewResponse(s.contextList()), nil
}

func (s *Server) WatchContexts(ctx context.Context, _ *connect.Request[ketuiv1.WatchContextsRequest], stream *connect.ServerStream[ketuiv1.ListContextsResponse]) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	kubeCh := s.opts.Manager.SubscribeContexts(ctx)
	var cfgCh <-chan struct{}
	if s.opts.Config != nil {
		cfgCh = s.opts.Config.Subscribe(ctx, config.TopicConfig)
	}
	for {
		if err := stream.Send(s.contextList()); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case _, ok := <-kubeCh:
			if !ok {
				return nil
			}
		case <-cfgCh:
		}
	}
}

// settingsErr maps the config store's errors about config.yaml to Connect codes.
func settingsErr(err error) error {
	if errors.Is(err, config.ErrFileBroken) {
		return connect.NewError(connect.CodeFailedPrecondition, err)
	}
	return connect.NewError(connect.CodeInternal, err)
}

func (s *Server) UpdateContext(_ context.Context, req *connect.Request[ketuiv1.UpdateContextRequest]) (*connect.Response[ketuiv1.UpdateContextResponse], error) {
	m := req.Msg
	if m.GetContext() == "" {
		return nil, invalidArg("context is required")
	}
	if s.opts.Config == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, nil)
	}
	patch := config.ContextPatch{Protected: m.Protected, ReadOnly: m.ReadOnly, Accent: m.Accent}
	if err := s.opts.Config.UpdateContext(m.GetContext(), patch); err != nil {
		return nil, settingsErr(err)
	}
	for _, c := range s.contexts() {
		if c.Name == m.GetContext() {
			return connect.NewResponse(&ketuiv1.UpdateContextResponse{Context: c}), nil
		}
	}
	c := &ketuiv1.ContextInfo{Name: m.GetContext()}
	s.addSettings(c)
	return connect.NewResponse(&ketuiv1.UpdateContextResponse{Context: c}), nil
}

func (s *Server) SetProtectPattern(_ context.Context, req *connect.Request[ketuiv1.SetProtectPatternRequest]) (*connect.Response[ketuiv1.SetProtectPatternResponse], error) {
	if s.opts.Config == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, nil)
	}
	if _, err := regexp.Compile(req.Msg.GetPattern()); err != nil {
		return nil, invalidArg(err.Error())
	}
	if err := s.opts.Config.SetProtectPattern(req.Msg.GetPattern()); err != nil {
		return nil, settingsErr(err)
	}
	return connect.NewResponse(&ketuiv1.SetProtectPatternResponse{}), nil
}

func (s *Server) ListNamespaces(ctx context.Context, req *connect.Request[ketuiv1.ListNamespacesRequest]) (*connect.Response[ketuiv1.ListNamespacesResponse], error) {
	names, err := s.opts.Manager.Namespaces(ctx, req.Msg.GetContext())
	if err != nil {
		// Without permission to list namespaces, offer the Context's default namespace.
		if apierrors.IsForbidden(err) {
			for _, c := range s.opts.Manager.Contexts() {
				if c.GetName() == req.Msg.GetContext() {
					ns := c.GetDefaultNamespace()
					if ns == "" {
						ns = "default"
					}
					return connect.NewResponse(&ketuiv1.ListNamespacesResponse{Namespaces: []string{ns}}), nil
				}
			}
		}
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.ListNamespacesResponse{Namespaces: names}), nil
}
