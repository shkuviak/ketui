package server

import (
	"context"
	"errors"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

var (
	metricsGV      = schema.GroupVersion{Group: "metrics.k8s.io", Version: "v1beta1"}
	podMetricsGVR  = metricsGV.WithResource("pods")
	nodeMetricsGVR = metricsGV.WithResource("nodes")
)

var errNoMetrics = connect.NewError(connect.CodeUnavailable, errors.New("metrics API (metrics-server) is not available"))

func (s *Server) WatchMetrics(ctx context.Context, req *connect.Request[ketuiv1.WatchMetricsRequest], stream *connect.ServerStream[ketuiv1.MetricsBatch]) error {
	ctxName := req.Msg.GetContext()
	cl, err := s.opts.Manager.Clients(ctxName)
	if err != nil {
		return toConnect(err)
	}
	if !metricsAvailable(cl) {
		return errNoMetrics
	}
	ticker := time.NewTicker(s.opts.MetricsInterval)
	defer ticker.Stop()
	ctx = kube.WithPriority(ctx, kube.PriorityView) // polled: it must not hold up what the user opens
	for {
		batch, err := s.pollMetrics(ctx, cl, req.Msg)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			ce := toConnect(err)
			// A metrics API that disappears or keeps failing ends the stream as Unavailable;
			// permission errors are reported as such.
			if c := connect.CodeOf(ce); c == connect.CodeNotFound {
				return errNoMetrics
			}
			return ce
		}
		if err := stream.Send(batch); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func metricsAvailable(cl *kube.Clients) bool {
	if cl.Discovery == nil {
		return false
	}
	rl, err := cl.Discovery.ServerResourcesForGroupVersion(metricsGV.String())
	if err != nil || rl == nil {
		return false
	}
	for _, r := range rl.APIResources {
		if r.Name == "pods" || r.Name == "nodes" {
			return true
		}
	}
	return false
}

func (s *Server) pollMetrics(ctx context.Context, cl *kube.Clients, req *ketuiv1.WatchMetricsRequest) (*ketuiv1.MetricsBatch, error) {
	batch := &ketuiv1.MetricsBatch{}
	now := timestamppb.New(s.opts.Now())
	if req.GetNodes() {
		list, err := cl.Dynamic.Resource(nodeMetricsGVR).List(ctx, metav1.ListOptions{})
		if err != nil {
			return nil, err
		}
		for i := range list.Items {
			it := &list.Items[i]
			batch.Samples = append(batch.Samples, &ketuiv1.MetricSample{
				Ref:   &ketuiv1.ResourceRef{Context: cl.Context, Kind: &ketuiv1.KindRef{Version: "v1", Kind: "Node"}, Name: it.GetName()},
				Time:  sampleTime(it, now),
				Usage: usageOf(it.Object["usage"]),
			})
		}
		return batch, nil
	}
	nss := req.GetNamespaces()
	if len(nss) == 0 {
		nss = []string{metav1.NamespaceAll}
	}
	for _, ns := range nss {
		list, err := cl.Dynamic.Resource(podMetricsGVR).Namespace(ns).List(ctx, metav1.ListOptions{})
		if err != nil {
			return nil, err
		}
		for i := range list.Items {
			it := &list.Items[i]
			total := &ketuiv1.ResourceAmounts{}
			cs, _, _ := unstructured.NestedSlice(it.Object, "containers")
			for _, c := range cs {
				cm, _ := c.(map[string]any)
				u := usageOf(cm["usage"])
				total.CpuMillis += u.CpuMillis
				total.MemoryBytes += u.MemoryBytes
			}
			batch.Samples = append(batch.Samples, &ketuiv1.MetricSample{
				Ref:   &ketuiv1.ResourceRef{Context: cl.Context, Kind: &ketuiv1.KindRef{Version: "v1", Kind: "Pod"}, Namespace: it.GetNamespace(), Name: it.GetName()},
				Time:  sampleTime(it, now),
				Usage: total,
			})
		}
	}
	return batch, nil
}

func sampleTime(it *unstructured.Unstructured, fallback *timestamppb.Timestamp) *timestamppb.Timestamp {
	if ts, ok, _ := unstructured.NestedString(it.Object, "timestamp"); ok {
		if t, err := time.Parse(time.RFC3339, ts); err == nil {
			return timestamppb.New(t)
		}
	}
	return fallback
}

func usageOf(v any) *ketuiv1.ResourceAmounts {
	out := &ketuiv1.ResourceAmounts{}
	m, _ := v.(map[string]any)
	if s, ok := m["cpu"].(string); ok {
		if q, err := resource.ParseQuantity(s); err == nil {
			out.CpuMillis = q.MilliValue()
		}
	}
	if s, ok := m["memory"].(string); ok {
		if q, err := resource.ParseQuantity(s); err == nil {
			out.MemoryBytes = q.Value()
		}
	}
	return out
}
