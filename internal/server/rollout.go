package server

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apiequality "k8s.io/apimachinery/pkg/api/equality"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Annotations of the Deployment controller and kubectl.
const (
	revisionAnnotation    = "deployment.kubernetes.io/revision"
	changeCauseAnnotation = "kubernetes.io/change-cause"
	podTemplateHashLabel  = "pod-template-hash"
)

// revision is one rollout revision with what a rollback to it applies.
type revision struct {
	info *ketuiv1.RolloutRevision
	// Deployments: the ReplicaSet's pod template. StatefulSets / DaemonSets: the
	// ControllerRevision's patch (as `kubectl rollout undo` applies it).
	template *corev1.PodTemplateSpec
	patch    []byte
}

func (s *Server) RolloutHistory(ctx context.Context, req *connect.Request[ketuiv1.RolloutHistoryRequest]) (*connect.Response[ketuiv1.RolloutHistoryResponse], error) {
	revs, _, err := s.revisions(ctx, req.Msg.GetRef())
	if err != nil {
		return nil, err
	}
	out := make([]*ketuiv1.RolloutRevision, len(revs))
	for i, r := range revs {
		out[i] = r.info
	}
	return connect.NewResponse(&ketuiv1.RolloutHistoryResponse{Revisions: out}), nil
}

func (s *Server) Rollback(ctx context.Context, req *connect.Request[ketuiv1.RollbackRequest]) (*connect.Response[ketuiv1.RollbackResponse], error) {
	ref := req.Msg.GetRef()
	revs, w, err := s.revisions(ctx, ref)
	if err != nil {
		return nil, err
	}
	to, err := pickRevision(revs, req.Msg.GetRevision())
	if err != nil {
		return nil, err
	}
	res := &ketuiv1.RollbackResponse{Revision: to.info.GetRevision()}
	apps := w.typed.AppsV1()
	ns, name := ref.GetNamespace(), ref.GetName()
	switch {
	case w.deploy != nil:
		if w.deploy.Spec.Paused {
			return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("deployment %s is paused: resume it before rolling back", name))
		}
		tmpl := to.template.DeepCopy()
		delete(tmpl.Labels, podTemplateHashLabel)
		cur := w.deploy.Spec.Template.DeepCopy()
		delete(cur.Labels, podTemplateHashLabel)
		if apiequality.Semantic.DeepEqual(cur, tmpl) {
			res.Skipped = true
			return connect.NewResponse(res), nil
		}
		patch, _ := json.Marshal([]map[string]any{{"op": "replace", "path": "/spec/template", "value": tmpl}})
		if _, err := apps.Deployments(ns).Patch(ctx, name, types.JSONPatchType, patch, metav1.PatchOptions{}); err != nil {
			return nil, toConnect(err)
		}
	case to.info.GetCurrent():
		res.Skipped = true
	case w.sts != nil:
		if _, err := apps.StatefulSets(ns).Patch(ctx, name, types.StrategicMergePatchType, to.patch, metav1.PatchOptions{}); err != nil {
			return nil, toConnect(err)
		}
	case w.ds != nil:
		if _, err := apps.DaemonSets(ns).Patch(ctx, name, types.StrategicMergePatchType, to.patch, metav1.PatchOptions{}); err != nil {
			return nil, toConnect(err)
		}
	}
	return connect.NewResponse(res), nil
}

// pickRevision finds a revision; 0 is the newest one before the current (`rollout undo`).
func pickRevision(revs []revision, want int64) (revision, error) {
	if want == 0 {
		seenCurrent := false
		for _, r := range revs { // newest first
			if r.info.GetCurrent() {
				seenCurrent = true
			} else if seenCurrent {
				return r, nil
			}
		}
		return revision{}, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("no previous revision to roll back to"))
	}
	for _, r := range revs {
		if r.info.GetRevision() == want {
			return r, nil
		}
	}
	return revision{}, connect.NewError(connect.CodeNotFound, fmt.Errorf("revision %d not found", want))
}

// workload is the object whose revisions are listed: one of the three is set.
type workload struct {
	typed  kubernetes.Interface
	deploy *appsv1.Deployment
	sts    *appsv1.StatefulSet
	ds     *appsv1.DaemonSet
}

// revisions lists a workload's revisions, newest first.
func (s *Server) revisions(ctx context.Context, ref *ketuiv1.ResourceRef) ([]revision, workload, error) {
	if ref == nil || ref.GetContext() == "" || ref.GetName() == "" || ref.GetNamespace() == "" {
		return nil, workload{}, invalidArg("ref with context, namespace and name is required")
	}
	if g := ref.GetKind().GetGroup(); g != "apps" {
		return nil, workload{}, invalidArg(fmt.Sprintf("%s has no rollout history", ref.GetKind().GetKind()))
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, workload{}, toConnect(err)
	}
	w := workload{typed: cl.Typed}
	apps := cl.Typed.AppsV1()
	ns, name := ref.GetNamespace(), ref.GetName()
	var revs []revision
	switch ref.GetKind().GetKind() {
	case "Deployment":
		d, err := apps.Deployments(ns).Get(ctx, name, getOpts)
		if err != nil {
			return nil, w, toConnect(err)
		}
		w.deploy = d
		rss, err := apps.ReplicaSets(ns).List(ctx, metav1.ListOptions{LabelSelector: metav1.FormatLabelSelector(d.Spec.Selector)})
		if err != nil {
			return nil, w, toConnect(err)
		}
		current := d.Annotations[revisionAnnotation]
		for i := range rss.Items {
			rs := &rss.Items[i]
			if c := metav1.GetControllerOf(rs); c == nil || c.UID != d.UID {
				continue
			}
			n, err := strconv.ParseInt(rs.Annotations[revisionAnnotation], 10, 64)
			if err != nil {
				continue
			}
			revs = append(revs, revision{
				info: &ketuiv1.RolloutRevision{
					Revision: n, Name: rs.Name, Created: timestamppb.New(rs.CreationTimestamp.Time),
					Images: images(&rs.Spec.Template), ChangeCause: rs.Annotations[changeCauseAnnotation],
					Current: rs.Annotations[revisionAnnotation] == current, Replicas: rs.Status.Replicas,
				},
				template: &rs.Spec.Template,
			})
		}
	case "StatefulSet":
		st, err := apps.StatefulSets(ns).Get(ctx, name, getOpts)
		if err != nil {
			return nil, w, toConnect(err)
		}
		w.sts = st
		if revs, err = controllerRevisions(ctx, cl.Typed, ns, st.UID, func(cr *appsv1.ControllerRevision) bool { return cr.Name == st.Status.UpdateRevision }); err != nil {
			return nil, w, err
		}
	case "DaemonSet":
		ds, err := apps.DaemonSets(ns).Get(ctx, name, getOpts)
		if err != nil {
			return nil, w, toConnect(err)
		}
		w.ds = ds
		// A DaemonSet runs its newest revision.
		if revs, err = controllerRevisions(ctx, cl.Typed, ns, ds.UID, nil); err != nil {
			return nil, w, err
		}
	default:
		return nil, w, invalidArg(fmt.Sprintf("%s has no rollout history", ref.GetKind().GetKind()))
	}
	slices.SortFunc(revs, func(a, b revision) int { return int(b.info.GetRevision() - a.info.GetRevision()) })
	if w.ds != nil && len(revs) > 0 {
		revs[0].info.Current = true
	}
	return revs, w, nil
}

// controllerRevisions lists the ControllerRevisions a workload owns.
func controllerRevisions(ctx context.Context, cs kubernetes.Interface, ns string, owner types.UID, current func(*appsv1.ControllerRevision) bool) ([]revision, error) {
	list, err := cs.AppsV1().ControllerRevisions(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, toConnect(err)
	}
	var revs []revision
	for i := range list.Items {
		cr := &list.Items[i]
		if c := metav1.GetControllerOf(cr); c == nil || c.UID != owner {
			continue
		}
		// The data is a strategic merge patch of the workload: {"spec":{"template":{…}}}.
		var data struct {
			Spec struct {
				Template corev1.PodTemplateSpec `json:"template"`
			} `json:"spec"`
		}
		_ = json.Unmarshal(cr.Data.Raw, &data)
		revs = append(revs, revision{
			info: &ketuiv1.RolloutRevision{
				Revision: cr.Revision, Name: cr.Name, Created: timestamppb.New(cr.CreationTimestamp.Time),
				Images: images(&data.Spec.Template), ChangeCause: cr.Annotations[changeCauseAnnotation],
				Current: current != nil && current(cr),
			},
			patch: cr.Data.Raw,
		})
	}
	return revs, nil
}

func images(t *corev1.PodTemplateSpec) []string {
	out := make([]string, 0, len(t.Spec.Containers))
	for _, c := range t.Spec.Containers {
		out = append(out, c.Image)
	}
	return out
}
