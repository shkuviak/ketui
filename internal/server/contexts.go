package server

import (
	"context"
	"sort"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/config"
)

// contexts returns the Manager's Contexts with protection flags merged in from config.
func (s *Server) contexts() []*ketuiv1.ContextInfo {
	in := s.opts.Manager.Contexts()
	out := make([]*ketuiv1.ContextInfo, 0, len(in))
	for _, c := range in {
		c = proto.Clone(c).(*ketuiv1.ContextInfo)
		if s.opts.Config != nil {
			c.Protected, c.ReadOnly = s.opts.Config.Protection(c.Name)
		}
		out = append(out, c)
	}
	return out
}

func (s *Server) ListContexts(context.Context, *connect.Request[ketuiv1.ListContextsRequest]) (*connect.Response[ketuiv1.ListContextsResponse], error) {
	return connect.NewResponse(&ketuiv1.ListContextsResponse{Contexts: s.contexts()}), nil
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
		if err := stream.Send(&ketuiv1.ListContextsResponse{Contexts: s.contexts()}); err != nil {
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

func (s *Server) SetProtection(_ context.Context, req *connect.Request[ketuiv1.SetProtectionRequest]) (*connect.Response[ketuiv1.SetProtectionResponse], error) {
	name := req.Msg.GetContext()
	if name == "" {
		return nil, invalidArg("context is required")
	}
	if s.opts.Config == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, nil)
	}
	if err := s.opts.Config.SetProtection(name, req.Msg.GetProtected(), req.Msg.GetReadOnly()); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	for _, c := range s.contexts() {
		if c.Name == name {
			return connect.NewResponse(&ketuiv1.SetProtectionResponse{Context: c}), nil
		}
	}
	p, ro := s.opts.Config.Protection(name)
	return connect.NewResponse(&ketuiv1.SetProtectionResponse{Context: &ketuiv1.ContextInfo{Name: name, Protected: p, ReadOnly: ro}}), nil
}

func (s *Server) ListNamespaces(ctx context.Context, req *connect.Request[ketuiv1.ListNamespacesRequest]) (*connect.Response[ketuiv1.ListNamespacesResponse], error) {
	cl, err := s.opts.Manager.Clients(req.Msg.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	list, err := cl.Typed.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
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
	out := make([]string, 0, len(list.Items))
	for _, n := range list.Items {
		out = append(out, n.Name)
	}
	sort.Strings(out)
	return connect.NewResponse(&ketuiv1.ListNamespacesResponse{Namespaces: out}), nil
}
