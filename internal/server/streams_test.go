package server

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/discovery/cached/memory"
	fakediscovery "k8s.io/client-go/discovery/fake"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

func TestLogsPod(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testPod("api-1", "main", "sidecar")}})
	c := ketuiv1connect.NewLogServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.Logs(ctx, connect.NewRequest(&ketuiv1.LogsRequest{
		Ref:       &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: "api-1"},
		Container: "*",
	}))
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for stream.Receive() {
		for _, l := range stream.Msg().Lines {
			seen[l.Pod+"/"+l.Container+":"+l.Text] = true
		}
	}
	if err := stream.Err(); err != nil {
		t.Fatal(err)
	}
	// The typed fake returns "fake logs" for every GetLogs call.
	if !seen["api-1/main:fake logs"] || !seen["api-1/sidecar:fake logs"] {
		t.Fatalf("got %v", seen)
	}
}

func TestLogsWorkloadFanOut(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment(), testPod("api-1", "main"), testPod("api-2", "main")}})
	pod := func(n string) *ketuiv1.Summary {
		return &ketuiv1.Summary{Ref: &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: n}}
	}
	h.mgr.watchEvents = []*ketuiv1.WatchEvent{
		{Type: ketuiv1.WatchEvent_TYPE_ADDED, Summaries: []*ketuiv1.Summary{pod("api-1"), pod("api-2")}},
		{Type: ketuiv1.WatchEvent_TYPE_SYNCED},
	}
	c := ketuiv1connect.NewLogServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.Logs(ctx, connect.NewRequest(&ketuiv1.LogsRequest{Ref: deployRef("dev")}))
	if err != nil {
		t.Fatal(err)
	}
	pods := map[string]bool{}
	for stream.Receive() {
		for _, l := range stream.Msg().Lines {
			pods[l.Pod] = true
			if l.Container != "main" {
				t.Fatalf("default container = %q", l.Container)
			}
		}
	}
	if stream.Err() != nil || !pods["api-1"] || !pods["api-2"] {
		t.Fatalf("pods %v err %v", pods, stream.Err())
	}
	if rel := h.mgr.lastWatch.GetRelated(); rel == nil || rel.Relation != "pods" || rel.From.Name != "api" {
		t.Fatalf("watch request: %v", h.mgr.lastWatch)
	}
}

func TestBatchLogs(t *testing.T) {
	items := make(chan logItem, 1200)
	for i := 0; i < 1100; i++ {
		items <- logItem{line: &ketuiv1.LogLine{Text: "x"}}
	}
	items <- logItem{err: "pod gone"}
	close(items)
	var sizes []int
	var errs []string
	err := batchLogs(context.Background(), items, func(c *ketuiv1.LogChunk) error {
		if c.Error != "" {
			errs = append(errs, c.Error)
		} else {
			sizes = append(sizes, len(c.Lines))
		}
		return nil
	})
	if err != nil || len(sizes) != 3 || sizes[0] != 500 || sizes[1] != 500 || sizes[2] != 100 || len(errs) != 1 {
		t.Fatalf("sizes %v errs %v err %v", sizes, errs, err)
	}
}

func TestMetricsUnavailable(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := ketuiv1connect.NewMetricsServiceClient(h.bearer(), h.http.URL)
	stream, err := c.WatchMetrics(context.Background(), connect.NewRequest(&ketuiv1.WatchMetricsRequest{Context: "dev"}))
	if err != nil {
		t.Fatal(err)
	}
	for stream.Receive() {
		t.Fatal("unexpected batch")
	}
	if connect.CodeOf(stream.Err()) != connect.CodeUnavailable {
		t.Fatalf("got %v", stream.Err())
	}
}

func TestMetricsPods(t *testing.T) {
	pm := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "metrics.k8s.io/v1beta1", "kind": "PodMetrics",
		"metadata":  map[string]any{"name": "api-1", "namespace": "default"},
		"timestamp": "2026-01-01T00:00:00Z",
		"containers": []any{
			map[string]any{"name": "a", "usage": map[string]any{"cpu": "250m", "memory": "64Mi"}},
			map[string]any{"name": "b", "usage": map[string]any{"cpu": "1", "memory": "1Ki"}},
		},
	}}
	h := newHarness(t, harnessOpts{})
	// Seeding would guess the resource "podmetricses"; create it under the real resource name.
	if _, err := h.dyn.Resource(podMetricsGVR).Namespace("default").Create(context.Background(), pm, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	fd := h.typed.Discovery().(*fakediscovery.FakeDiscovery)
	fd.Resources = append(fd.Resources, &metav1.APIResourceList{GroupVersion: "metrics.k8s.io/v1beta1",
		APIResources: []metav1.APIResource{{Name: "pods", Kind: "PodMetrics", Namespaced: true}}})
	h.clients.Discovery = memory.NewMemCacheClient(fd)

	c := ketuiv1connect.NewMetricsServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.WatchMetrics(ctx, connect.NewRequest(&ketuiv1.WatchMetricsRequest{Context: "dev", Namespaces: []string{"default"}}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	s := stream.Msg().Samples
	if len(s) != 1 || s[0].Ref.Name != "api-1" || s[0].Usage.CpuMillis != 1250 || s[0].Usage.MemoryBytes != 64*1024*1024+1024 {
		t.Fatalf("got %v", s)
	}
}

func TestWatchForwardsManagerEvents(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.mgr.watchEvents = []*ketuiv1.WatchEvent{
		{Type: ketuiv1.WatchEvent_TYPE_ADDED, Summaries: []*ketuiv1.Summary{{Status: "Running"}}},
		{Type: ketuiv1.WatchEvent_TYPE_SYNCED},
	}
	c := resClient(h)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.Watch(ctx, connect.NewRequest(&ketuiv1.WatchRequest{Context: "dev"}))
	if err != nil {
		t.Fatal(err)
	}
	var types []ketuiv1.WatchEvent_Type
	for len(types) < 2 && stream.Receive() {
		types = append(types, stream.Msg().Type)
	}
	if len(types) != 2 || types[1] != ketuiv1.WatchEvent_TYPE_SYNCED {
		t.Fatalf("got %v (%v)", types, stream.Err())
	}
	if h.srv.Activity().Open() == 0 {
		t.Fatal("an open stream must count as a connected client")
	}
	cancel()
	stream.Close()
	deadline := time.Now().Add(2 * time.Second)
	for h.srv.Activity().Open() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if h.srv.Activity().Open() != 0 {
		t.Fatal("stream not released")
	}
}

func TestStateAndLayouts(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := ketuiv1connect.NewStateServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := c.SaveState(ctx, connect.NewRequest(&ketuiv1.SaveStateRequest{UiStateJson: `{"v":1}`})); err != nil {
		t.Fatal(err)
	}
	st, err := c.GetState(ctx, connect.NewRequest(&ketuiv1.GetStateRequest{}))
	if err != nil || st.Msg.UiStateJson != `{"v":1}` {
		t.Fatalf("%v %v", err, st)
	}
	lay, err := c.GetLayouts(ctx, connect.NewRequest(&ketuiv1.GetLayoutsRequest{}))
	if err != nil || len(lay.Msg.Layouts) == 0 {
		t.Fatalf("%v %v", err, lay)
	}

	if err := h.cfg.Watch(ctx); err != nil {
		t.Fatal(err)
	}
	stream, err := c.WatchLayouts(ctx, connect.NewRequest(&ketuiv1.GetLayoutsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	writeTestFile(t, h.cfg.Path("layouts.yaml"), "layouts:\n  - kind: {group: example.com, kind: Widget}\n    panes: [{relation: owned}]\n")
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	last := stream.Msg().Layouts[len(stream.Msg().Layouts)-1]
	if !strings.EqualFold(last.Kind.Kind, "Widget") {
		t.Fatalf("got %v", last)
	}
}

func TestLogsMultipleRefs(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment(), testPod("api-1", "main"), testPod("api-2", "main"), testPod("solo", "main")}})
	pod := func(n string) *ketuiv1.Summary {
		return &ketuiv1.Summary{Ref: &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: n}}
	}
	h.mgr.watchEvents = []*ketuiv1.WatchEvent{
		{Type: ketuiv1.WatchEvent_TYPE_ADDED, Summaries: []*ketuiv1.Summary{pod("api-1"), pod("api-2")}},
		{Type: ketuiv1.WatchEvent_TYPE_SYNCED},
	}
	podRef := func(n string) *ketuiv1.ResourceRef {
		return &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: n}
	}
	c := ketuiv1connect.NewLogServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// api-1 is both listed directly and a pod of the deployment: it must stream once.
	stream, err := c.Logs(ctx, connect.NewRequest(&ketuiv1.LogsRequest{
		Ref:  podRef("api-1"),
		Refs: []*ketuiv1.ResourceRef{deployRef("dev"), podRef("solo"), podRef("api-1")},
	}))
	if err != nil {
		t.Fatal(err)
	}
	lines := map[string]int{}
	for stream.Receive() {
		for _, l := range stream.Msg().Lines {
			lines[l.Pod]++
		}
	}
	if stream.Err() != nil {
		t.Fatal(stream.Err())
	}
	want := map[string]int{"api-1": 1, "api-2": 1, "solo": 1}
	if len(lines) != len(want) {
		t.Fatalf("lines per pod %v", lines)
	}
	for k, v := range want {
		if lines[k] != v {
			t.Fatalf("lines per pod %v", lines)
		}
	}

	// A ref on another context is rejected.
	stream, err = c.Logs(ctx, connect.NewRequest(&ketuiv1.LogsRequest{
		Ref:  podRef("api-1"),
		Refs: []*ketuiv1.ResourceRef{{Context: "prod-eu", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: "x"}},
	}))
	if err == nil {
		for stream.Receive() {
		}
		err = stream.Err()
	}
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("err = %v", err)
	}
}

// Following a workload: a pod created later joins the stream, a restart is announced, a deleted
// pod is reported (US-8.6).
func TestLogsFollowWorkload(t *testing.T) {
	oldMin, oldMax := logPollMin, logPollMax
	logPollMin, logPollMax = 5*time.Millisecond, 20*time.Millisecond
	t.Cleanup(func() { logPollMin, logPollMax = oldMin, oldMax })

	running := func(p *corev1.Pod, started time.Time) *corev1.Pod {
		p.Status.Phase = corev1.PodRunning
		p.Status.ContainerStatuses = []corev1.ContainerStatus{{Name: "main", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{StartedAt: metav1.NewTime(started)}}}}
		return p
	}
	t0 := time.Now().Add(-time.Hour)
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment(), testPod("api-1", "main"), running(testPod("api-2", "main"), t0)}})
	pod := func(n string) *ketuiv1.Summary {
		return &ketuiv1.Summary{Ref: &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: n}}
	}
	h.mgr.watchEvents = []*ketuiv1.WatchEvent{
		{Type: ketuiv1.WatchEvent_TYPE_ADDED, Summaries: []*ketuiv1.Summary{pod("api-1")}},
		{Type: ketuiv1.WatchEvent_TYPE_SYNCED},
		{Type: ketuiv1.WatchEvent_TYPE_ADDED, Summaries: []*ketuiv1.Summary{pod("api-2")}},
		{Type: ketuiv1.WatchEvent_TYPE_DELETED, Summaries: []*ketuiv1.Summary{pod("api-1")}},
	}
	c := ketuiv1connect.NewLogServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.Logs(ctx, connect.NewRequest(&ketuiv1.LogsRequest{Ref: deployRef("dev"), Follow: true}))
	if err != nil {
		t.Fatal(err)
	}
	var infos []string
	api2 := 0
	restarted := false
	for stream.Receive() {
		if i := stream.Msg().GetInfo(); i != "" {
			infos = append(infos, i)
		}
		for _, l := range stream.Msg().Lines {
			if l.Pod == "api-2" {
				api2++
			}
		}
		if api2 > 0 && !restarted {
			restarted = true // the container restarts: a newer instance runs
			p := running(testPod("api-2", "main"), t0.Add(time.Minute))
			if _, err := h.typed.CoreV1().Pods("default").UpdateStatus(ctx, p, metav1.UpdateOptions{}); err != nil {
				t.Fatal(err)
			}
		}
		if slices.Contains(infos, "api-2/main restarted") && slices.Contains(infos, "pod api-1 deleted") && slices.Contains(infos, "new pod api-2: following it") {
			cancel()
			return
		}
	}
	t.Fatalf("infos %q, api-2 lines %d, err %v", infos, api2, stream.Err())
}

func TestLogsSince(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testPod("api-1", "main")}})
	c := ketuiv1connect.NewLogServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream, err := c.Logs(ctx, connect.NewRequest(&ketuiv1.LogsRequest{
		Ref:          &ketuiv1.ResourceRef{Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: "api-1"},
		SinceSeconds: 300,
		TailLines:    50_000,
	}))
	if err != nil {
		t.Fatal(err)
	}
	for stream.Receive() {
	}
	if err := stream.Err(); err != nil {
		t.Fatal(err)
	}
	var opts *corev1.PodLogOptions
	for _, a := range h.typed.Actions() {
		if g, ok := a.(clienttesting.GenericAction); ok && a.GetSubresource() == "log" {
			opts, _ = g.GetValue().(*corev1.PodLogOptions)
		}
	}
	if opts == nil || opts.SinceSeconds == nil || *opts.SinceSeconds != 300 || opts.TailLines == nil || *opts.TailLines != 50_000 {
		t.Fatalf("log options = %+v", opts)
	}
}
