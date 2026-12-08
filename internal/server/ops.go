package server

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/yaml"

	ketuiv1 "ketui/gen/ketui/v1"
)

var getOpts = metav1.GetOptions{}

// RestartedAtAnnotation is the pod template annotation that triggers a rollout restart.
const RestartedAtAnnotation = "kubectl.kubernetes.io/restartedAt"

func (s *Server) Apply(ctx context.Context, req *connect.Request[ketuiv1.ApplyRequest]) (*connect.Response[ketuiv1.ApplyResponse], error) {
	t, err := s.resolve(ctx, req.Msg.GetRef())
	if err != nil {
		return nil, err
	}
	js, err := yaml.YAMLToJSON([]byte(req.Msg.GetYaml()))
	if err != nil {
		return nil, invalidArg("invalid YAML: " + err.Error())
	}
	obj := &unstructured.Unstructured{}
	if err := obj.UnmarshalJSON(js); err != nil {
		return nil, invalidArg("invalid object: " + err.Error())
	}
	if obj.GetKind() != t.kind.GetKind() {
		return nil, invalidArg(fmt.Sprintf("kind %q does not match %q", obj.GetKind(), t.kind.GetKind()))
	}
	if gv := obj.GroupVersionKind().Group; gv != t.gvr.Group {
		return nil, invalidArg(fmt.Sprintf("apiVersion group %q does not match %q", gv, t.gvr.Group))
	}
	if obj.GetName() != t.ref.GetName() {
		return nil, invalidArg(fmt.Sprintf("name %q does not match %q", obj.GetName(), t.ref.GetName()))
	}
	if t.ns != "" {
		if obj.GetNamespace() == "" {
			obj.SetNamespace(t.ns)
		} else if obj.GetNamespace() != t.ns {
			return nil, invalidArg(fmt.Sprintf("namespace %q does not match %q", obj.GetNamespace(), t.ns))
		}
	}
	if req.Msg.GetResourceVersion() == "" {
		return nil, invalidArg("resource_version is required")
	}
	obj.SetResourceVersion(req.Msg.GetResourceVersion())
	unstructured.RemoveNestedField(obj.Object, "metadata", "managedFields")

	updated, err := t.ri.Update(ctx, obj, metav1.UpdateOptions{})
	if apierrors.IsConflict(err) {
		cur, gerr := t.ri.Get(ctx, t.ref.GetName(), getOpts)
		if gerr != nil {
			return nil, toConnect(gerr)
		}
		y, yerr := toYAML(cur)
		if yerr != nil {
			return nil, connect.NewError(connect.CodeInternal, yerr)
		}
		return connect.NewResponse(&ketuiv1.ApplyResponse{
			Conflict:               true,
			CurrentYaml:            y,
			CurrentResourceVersion: cur.GetResourceVersion(),
		}), nil
	}
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.ApplyResponse{ResourceVersion: updated.GetResourceVersion()}), nil
}

func (s *Server) Delete(ctx context.Context, req *connect.Request[ketuiv1.DeleteRequest]) (*connect.Response[ketuiv1.DeleteResponse], error) {
	t, err := s.resolve(ctx, req.Msg.GetRef())
	if err != nil {
		return nil, err
	}
	fg := metav1.DeletePropagationForeground
	if err := t.ri.Delete(ctx, t.ref.GetName(), metav1.DeleteOptions{PropagationPolicy: &fg}); err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.DeleteResponse{}), nil
}

func (s *Server) Scale(ctx context.Context, req *connect.Request[ketuiv1.ScaleRequest]) (*connect.Response[ketuiv1.ScaleResponse], error) {
	if req.Msg.GetReplicas() < 0 {
		return nil, invalidArg("replicas must be >= 0")
	}
	t, err := s.resolve(ctx, req.Msg.GetRef())
	if err != nil {
		return nil, err
	}
	patch, _ := json.Marshal(map[string]any{"spec": map[string]any{"replicas": req.Msg.GetReplicas()}})
	if _, err := t.ri.Patch(ctx, t.ref.GetName(), types.MergePatchType, patch, metav1.PatchOptions{}, "scale"); err != nil {
		if apierrors.IsNotFound(err) {
			// Either the object or its scale subresource is missing.
			if _, gerr := t.ri.Get(ctx, t.ref.GetName(), getOpts); gerr == nil {
				return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("%s is not scalable", t.kind.GetKind()))
			}
		}
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.ScaleResponse{}), nil
}

func (s *Server) Restart(ctx context.Context, req *connect.Request[ketuiv1.RestartRequest]) (*connect.Response[ketuiv1.RestartResponse], error) {
	t, err := s.resolve(ctx, req.Msg.GetRef())
	if err != nil {
		return nil, err
	}
	obj, err := t.ri.Get(ctx, t.ref.GetName(), getOpts)
	if err != nil {
		return nil, toConnect(err)
	}
	if _, found, _ := unstructured.NestedMap(obj.Object, "spec", "template"); !found {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("%s has no pod template and can't be restarted", t.kind.GetKind()))
	}
	patch, _ := json.Marshal(map[string]any{"spec": map[string]any{"template": map[string]any{"metadata": map[string]any{
		"annotations": map[string]string{RestartedAtAnnotation: s.opts.Now().Format(time.RFC3339)},
	}}}})
	if _, err := t.ri.Patch(ctx, t.ref.GetName(), types.MergePatchType, patch, metav1.PatchOptions{}); err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.RestartResponse{}), nil
}
