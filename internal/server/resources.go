package server

import (
	"context"

	"connectrpc.com/connect"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"sigs.k8s.io/yaml"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

// target is a resolved ResourceRef.
type target struct {
	ref     *ketuiv1.ResourceRef
	clients *kube.Clients
	gvr     schema.GroupVersionResource
	kind    *ketuiv1.Kind
	ri      dynamic.ResourceInterface
	ns      string // "" for cluster-scoped
}

func (s *Server) resolve(ctx context.Context, ref *ketuiv1.ResourceRef) (*target, error) {
	if ref == nil || ref.GetContext() == "" || ref.GetName() == "" || ref.GetKind().GetKind() == "" {
		return nil, invalidArg("ref with context, kind and name is required")
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	gvr, kind, err := s.opts.Manager.ResolveKind(ctx, ref.GetContext(), ref.GetKind())
	if err != nil {
		return nil, toConnect(err)
	}
	t := &target{ref: ref, clients: cl, gvr: gvr, kind: kind}
	if kind.GetNamespaced() {
		if ref.GetNamespace() == "" {
			return nil, invalidArg("namespace is required for namespaced kind " + kind.GetKind())
		}
		t.ns = ref.GetNamespace()
		t.ri = cl.Dynamic.Resource(gvr).Namespace(t.ns)
	} else {
		t.ri = cl.Dynamic.Resource(gvr)
	}
	return t, nil
}

// toYAML renders an object as YAML with metadata.managedFields stripped.
func toYAML(obj *unstructured.Unstructured) (string, error) {
	o := obj.DeepCopy()
	unstructured.RemoveNestedField(o.Object, "metadata", "managedFields")
	b, err := yaml.Marshal(o.Object)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func (s *Server) ListKinds(ctx context.Context, req *connect.Request[ketuiv1.ListKindsRequest]) (*connect.Response[ketuiv1.ListKindsResponse], error) {
	kinds, err := s.opts.Manager.Kinds(ctx, req.Msg.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.ListKindsResponse{Kinds: kinds}), nil
}

func (s *Server) ListBuiltinKinds(context.Context, *connect.Request[ketuiv1.ListBuiltinKindsRequest]) (*connect.Response[ketuiv1.ListBuiltinKindsResponse], error) {
	return connect.NewResponse(&ketuiv1.ListBuiltinKindsResponse{Kinds: s.opts.Manager.BuiltinKinds()}), nil
}

func (s *Server) GetKind(ctx context.Context, req *connect.Request[ketuiv1.GetKindRequest]) (*connect.Response[ketuiv1.GetKindResponse], error) {
	_, kind, err := s.opts.Manager.ResolveKind(ctx, req.Msg.GetContext(), req.Msg.GetKind())
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.GetKindResponse{Kind: kind}), nil
}

func (s *Server) Prefetch(_ context.Context, req *connect.Request[ketuiv1.PrefetchRequest]) (*connect.Response[ketuiv1.PrefetchResponse], error) {
	if err := s.opts.Manager.Prefetch(req.Msg.GetContext(), req.Msg.GetNamespaces(), req.Msg.GetKinds()); err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.PrefetchResponse{}), nil
}

func (s *Server) ListRelations(_ context.Context, req *connect.Request[ketuiv1.ListRelationsRequest]) (*connect.Response[ketuiv1.ListRelationsResponse], error) {
	return connect.NewResponse(&ketuiv1.ListRelationsResponse{Relations: s.opts.Manager.Relations(req.Msg.GetKind())}), nil
}

func (s *Server) Watch(ctx context.Context, req *connect.Request[ketuiv1.WatchRequest], stream *connect.ServerStream[ketuiv1.WatchEvent]) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	ch, err := s.opts.Manager.Watch(ctx, req.Msg)
	if err != nil {
		return toConnect(err)
	}
	return forward(ctx, ch, stream.Send)
}

func (s *Server) WatchGraph(ctx context.Context, req *connect.Request[ketuiv1.WatchGraphRequest], stream *connect.ServerStream[ketuiv1.Graph]) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	ch, err := s.opts.Manager.WatchGraph(ctx, req.Msg)
	if err != nil {
		return toConnect(err)
	}
	return forward(ctx, ch, stream.Send)
}

// forward sends everything from ch until it is closed or ctx is done.
func forward[T any](ctx context.Context, ch <-chan T, send func(T) error) error {
	for {
		select {
		case <-ctx.Done():
			return nil
		case v, ok := <-ch:
			if !ok {
				return nil
			}
			if err := send(v); err != nil {
				return err
			}
		}
	}
}

func (s *Server) GetObject(ctx context.Context, req *connect.Request[ketuiv1.GetObjectRequest]) (*connect.Response[ketuiv1.GetObjectResponse], error) {
	t, err := s.resolve(ctx, req.Msg.GetRef())
	if err != nil {
		return nil, err
	}
	obj, err := t.ri.Get(ctx, t.ref.GetName(), getOpts)
	if err != nil {
		return nil, toConnect(err)
	}
	y, err := toYAML(obj)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&ketuiv1.GetObjectResponse{
		Yaml:            y,
		ResourceVersion: obj.GetResourceVersion(),
	}), nil
}

func (s *Server) GetSchema(ctx context.Context, req *connect.Request[ketuiv1.GetSchemaRequest]) (*connect.Response[ketuiv1.GetSchemaResponse], error) {
	cl, err := s.opts.Manager.Clients(req.Msg.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	gvr, kind, err := s.opts.Manager.ResolveKind(ctx, req.Msg.GetContext(), req.Msg.GetKind())
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.GetSchemaResponse{JsonSchema: s.jsonSchema(cl, gvr.GroupVersion().WithKind(kind.GetKind()))}), nil
}

// Search serves the Command Bar's resource search from the warm cache (never starts informers).
func (s *Server) Search(ctx context.Context, req *connect.Request[ketuiv1.SearchRequest]) (*connect.Response[ketuiv1.SearchResponse], error) {
	if req.Msg.GetContext() == "" {
		return nil, invalidArg("context is required")
	}
	sums, err := s.opts.Manager.Search(ctx, req.Msg)
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.SearchResponse{Summaries: sums}), nil
}
