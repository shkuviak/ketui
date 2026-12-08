package server

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/kube"
)

const (
	logBatchLines   = 500
	logBatchWait    = 50 * time.Millisecond
	defaultTailLogs = 500
	// DefaultContainerAnnotation names the container kubectl picks by default.
	DefaultContainerAnnotation = "kubectl.kubernetes.io/default-container"
)

type podKey struct{ ns, name string }

type logItem struct {
	line *ketuiv1.LogLine
	err  string
}

func (s *Server) Logs(ctx context.Context, req *connect.Request[ketuiv1.LogsRequest], stream *connect.ServerStream[ketuiv1.LogChunk]) error {
	ref := req.Msg.GetRef()
	if ref == nil || ref.GetContext() == "" || ref.GetName() == "" {
		return invalidArg("ref with context and name is required")
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return toConnect(err)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	refs := append([]*ketuiv1.ResourceRef{ref}, req.Msg.GetRefs()...)
	for _, r := range refs[1:] {
		if r.GetName() == "" || (r.GetContext() != "" && r.GetContext() != ref.GetContext()) {
			return invalidArg("every ref needs a name and the same context as `ref`")
		}
	}
	items := make(chan logItem, 1024)
	pods, srcErrs, err := s.logPods(ctx, ref.GetContext(), refs)
	if err != nil {
		return err
	}
	if len(pods) == 0 {
		if len(srcErrs) > 0 {
			return connect.NewError(connect.CodeNotFound, errors.New(strings.Join(srcErrs, "; ")))
		}
		return connect.NewError(connect.CodeNotFound, errors.New("no pods found"))
	}
	for _, e := range srcErrs {
		items <- logItem{err: e}
	}

	var wg sync.WaitGroup
	for _, p := range pods {
		containers, err := s.logContainers(ctx, cl, p, req.Msg.GetContainer())
		if err != nil {
			if len(pods) == 1 {
				return toConnect(err)
			}
			items <- logItem{err: fmt.Sprintf("%s: %v", p.name, err)}
			continue
		}
		for _, c := range containers {
			wg.Add(1)
			go func(p podKey, c string) {
				defer wg.Done()
				s.streamLogs(ctx, cl, p, c, req.Msg, items)
			}(p, c)
		}
	}
	go func() {
		wg.Wait()
		close(items)
	}()
	return batchLogs(ctx, items, stream.Send)
}

// logPods resolves refs (pods, or workloads expanded through the `pods` Relation) into a
// de-duplicated pod list, in order. With a single ref its error is returned as is; with several,
// a failing ref becomes a source error and the others still stream.
func (s *Server) logPods(ctx context.Context, kctx string, refs []*ketuiv1.ResourceRef) ([]podKey, []string, error) {
	seen := map[podKey]bool{}
	var pods []podKey
	var errs []string
	for _, r := range refs {
		var got []podKey
		if r.GetKind().GetGroup() == "" && r.GetKind().GetKind() == "Pod" {
			got = []podKey{{r.GetNamespace(), r.GetName()}}
		} else {
			rr := r
			if rr.GetContext() == "" {
				rr = &ketuiv1.ResourceRef{Context: kctx, Kind: r.GetKind(), Namespace: r.GetNamespace(), Name: r.GetName(), Uid: r.GetUid()}
			}
			var err error
			got, err = s.relatedPods(ctx, rr)
			if err != nil {
				if len(refs) == 1 {
					return nil, nil, err
				}
				errs = append(errs, fmt.Sprintf("%s/%s: %v", r.GetKind().GetKind(), r.GetName(), err))
				continue
			}
		}
		for _, p := range got {
			if !seen[p] {
				seen[p] = true
				pods = append(pods, p)
			}
		}
	}
	return pods, errs, nil
}

// relatedPods lists the pods of a workload through the Manager's `pods` Relation (snapshot only).
func (s *Server) relatedPods(ctx context.Context, ref *ketuiv1.ResourceRef) ([]podKey, error) {
	wctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	ch, err := s.opts.Manager.Watch(wctx, &ketuiv1.WatchRequest{
		Context:  ref.GetContext(),
		Selector: &ketuiv1.WatchRequest_Related{Related: &ketuiv1.RelatedSelector{From: ref, Relation: "pods"}},
	})
	if err != nil {
		return nil, toConnect(err)
	}
	seen := map[podKey]bool{}
	var out []podKey
	for {
		select {
		case <-wctx.Done():
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return out, nil // best effort: whatever arrived before the timeout
		case ev, ok := <-ch:
			if !ok {
				return out, nil
			}
			switch ev.GetType() {
			case ketuiv1.WatchEvent_TYPE_ADDED, ketuiv1.WatchEvent_TYPE_MODIFIED:
				for _, sm := range ev.GetSummaries() {
					k := podKey{sm.GetRef().GetNamespace(), sm.GetRef().GetName()}
					if !seen[k] {
						seen[k] = true
						out = append(out, k)
					}
				}
			case ketuiv1.WatchEvent_TYPE_SYNCED:
				return out, nil
			case ketuiv1.WatchEvent_TYPE_STATUS:
				st := ev.GetStatus()
				switch st.GetCode() {
				case ketuiv1.StreamStatus_CODE_FORBIDDEN:
					return nil, connect.NewError(connect.CodePermissionDenied, errors.New(st.GetMessage()))
				case ketuiv1.StreamStatus_CODE_NOT_FOUND:
					return nil, connect.NewError(connect.CodeNotFound, errors.New(st.GetMessage()))
				case ketuiv1.StreamStatus_CODE_AUTH_ERROR:
					return nil, connect.NewError(connect.CodeUnauthenticated, errors.New(st.GetMessage()))
				}
			}
		}
	}
}

// logContainers resolves the requested container name for one pod: "" = default container,
// "*" = every container.
func (s *Server) logContainers(ctx context.Context, cl *kube.Clients, p podKey, want string) ([]string, error) {
	if want != "" && want != "*" {
		return []string{want}, nil
	}
	pod, err := cl.Typed.CoreV1().Pods(p.ns).Get(ctx, p.name, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	if want == "*" {
		out := make([]string, 0, len(pod.Spec.Containers))
		for _, c := range pod.Spec.Containers {
			out = append(out, c.Name)
		}
		return out, nil
	}
	return []string{defaultContainer(pod)}, nil
}

func defaultContainer(pod *corev1.Pod) string {
	if n := pod.Annotations[DefaultContainerAnnotation]; n != "" {
		for _, c := range pod.Spec.Containers {
			if c.Name == n {
				return n
			}
		}
	}
	if len(pod.Spec.Containers) > 0 {
		return pod.Spec.Containers[0].Name
	}
	return ""
}

func (s *Server) streamLogs(ctx context.Context, cl *kube.Clients, p podKey, container string, req *ketuiv1.LogsRequest, out chan<- logItem) {
	tail := req.GetTailLines()
	if tail == 0 {
		tail = defaultTailLogs
	}
	opts := &corev1.PodLogOptions{
		Container:  container,
		Follow:     req.GetFollow(),
		Previous:   req.GetPrevious(),
		Timestamps: req.GetTimestamps(),
	}
	if tail > 0 {
		opts.TailLines = &tail
	}
	send := func(it logItem) bool {
		select {
		case out <- it:
			return true
		case <-ctx.Done():
			return false
		}
	}
	rc, err := cl.Typed.CoreV1().Pods(p.ns).GetLogs(p.name, opts).Stream(ctx)
	if err != nil {
		if ctx.Err() == nil {
			send(logItem{err: fmt.Sprintf("%s/%s: %v", p.name, container, err)})
		}
		return
	}
	defer rc.Close()
	r := bufio.NewReaderSize(rc, 64*1024)
	for {
		text, err := r.ReadString('\n')
		if text != "" {
			text = strings.TrimRight(text, "\r\n")
			line := &ketuiv1.LogLine{Pod: p.name, Container: container, Text: text}
			if req.GetTimestamps() {
				if ts, rest, ok := strings.Cut(text, " "); ok && looksLikeTimestamp(ts) {
					line.Timestamp, line.Text = ts, rest
				}
			}
			if !send(logItem{line: line}) {
				return
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) && ctx.Err() == nil {
				send(logItem{err: fmt.Sprintf("%s/%s: %v", p.name, container, err)})
			}
			return
		}
	}
}

func looksLikeTimestamp(s string) bool {
	_, err := time.Parse(time.RFC3339Nano, s)
	return err == nil
}

// batchLogs groups lines into chunks of up to logBatchLines, sent at most logBatchWait after the
// first buffered line. Source errors are sent as their own chunk.
func batchLogs(ctx context.Context, items <-chan logItem, send func(*ketuiv1.LogChunk) error) error {
	var batch []*ketuiv1.LogLine
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	flush := func() error {
		timer.Stop()
		if len(batch) == 0 {
			return nil
		}
		err := send(&ketuiv1.LogChunk{Lines: batch})
		batch = nil
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-timer.C:
			if err := flush(); err != nil {
				return err
			}
		case it, ok := <-items:
			if !ok {
				return flush()
			}
			if it.err != "" {
				if err := flush(); err != nil {
					return err
				}
				if err := send(&ketuiv1.LogChunk{Error: it.err}); err != nil {
					return err
				}
				continue
			}
			if len(batch) == 0 {
				timer.Reset(logBatchWait)
			}
			batch = append(batch, it.line)
			if len(batch) >= logBatchLines {
				if err := flush(); err != nil {
					return err
				}
			}
		}
	}
}
