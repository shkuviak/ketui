package server

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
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

// Timings of a following stream: polling a pod while waiting for a container to (re)start.
var (
	logPollMin = time.Second
	logPollMax = 10 * time.Second
)

type logItem struct {
	line *ketuiv1.LogLine
	err  string
	info string
}

// podEvent is a change in a followed workload's pod list.
type podEvent struct {
	pod     podKey
	deleted bool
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
	// Following, the workloads' pod lists stay watched: new pods join the stream (US-8.6).
	follow := req.Msg.GetFollow() && !req.Msg.GetPrevious()
	pods, events, srcErrs, err := s.logPods(ctx, ref.GetContext(), refs, follow)
	if err != nil {
		return err
	}
	if len(pods) == 0 && events == nil {
		if len(srcErrs) > 0 {
			return connect.NewError(connect.CodeNotFound, errors.New(strings.Join(srcErrs, "; ")))
		}
		return connect.NewError(connect.CodeNotFound, errors.New("no pods found"))
	}
	ls := &logSession{s: s, cl: cl, ctx: ctx, req: req.Msg, follow: follow, items: make(chan logItem, 1024), pods: map[podKey]*followedPod{}}
	for _, e := range srcErrs {
		ls.items <- logItem{err: e}
	}
	if len(pods) == 0 {
		ls.items <- logItem{info: "no pods yet: waiting for new ones"}
	}
	for _, p := range pods {
		if err := ls.addPod(p, false, len(pods) == 1 && events == nil); err != nil {
			return toConnect(err)
		}
	}
	if events != nil {
		ls.wg.Add(1)
		go func() {
			defer ls.wg.Done()
			ls.watchPods(events)
		}()
	}
	go func() {
		ls.wg.Wait()
		close(ls.items)
	}()
	err = batchLogs(ctx, ls.items, stream.Send)
	cancel()
	for range ls.items { // every stream stops before the call returns
	}
	return err
}

// logSession is one Logs call: the streams of every followed pod and container.
type logSession struct {
	s      *Server
	cl     *kube.Clients
	ctx    context.Context
	req    *ketuiv1.LogsRequest
	follow bool
	items  chan logItem
	wg     sync.WaitGroup

	mu   sync.Mutex
	pods map[podKey]*followedPod
}

type followedPod struct {
	cancel context.CancelFunc
	gone   bool // its deletion was reported
}

func (ls *logSession) send(it logItem) bool {
	select {
	case ls.items <- it:
		return true
	case <-ls.ctx.Done():
		return false
	}
}

// addPod starts streaming a pod's containers. fresh = a pod created after the stream opened: its
// containers may not have started yet, so it waits for them. With strict, a failure is returned
// instead of shown inline (a single pod).
func (ls *logSession) addPod(p podKey, fresh, strict bool) error {
	ls.mu.Lock()
	if _, ok := ls.pods[p]; ok {
		ls.mu.Unlock()
		return nil
	}
	pctx, cancel := context.WithCancel(ls.ctx)
	ls.pods[p] = &followedPod{cancel: cancel}
	ls.mu.Unlock()

	containers, err := ls.s.logContainers(pctx, ls.cl, p, ls.req.GetContainer())
	if err != nil {
		if strict {
			return err
		}
		ls.send(logItem{err: fmt.Sprintf("%s: %v", p.name, err)})
		return nil
	}
	for _, c := range containers {
		ls.wg.Add(1)
		go func(c string) {
			defer ls.wg.Done()
			ls.followContainer(pctx, p, c, fresh)
		}(c)
	}
	return nil
}

// podGone reports a pod's deletion once and stops its streams.
func (ls *logSession) podGone(p podKey) {
	ls.mu.Lock()
	fp := ls.pods[p]
	first := fp != nil && !fp.gone
	if fp != nil {
		fp.gone = true
		fp.cancel()
		delete(ls.pods, p) // a pod recreated with the same name (StatefulSet) is followed again
	}
	ls.mu.Unlock()
	if first && ls.ctx.Err() == nil {
		ls.send(logItem{info: fmt.Sprintf("pod %s deleted", p.name)})
	}
}

// watchPods follows a workload's pod list after its initial snapshot.
func (ls *logSession) watchPods(events <-chan podEvent) {
	for {
		select {
		case <-ls.ctx.Done():
			return
		case ev, ok := <-events:
			if !ok {
				return
			}
			if ev.deleted {
				ls.podGone(ev.pod)
				continue
			}
			ls.mu.Lock()
			_, known := ls.pods[ev.pod]
			ls.mu.Unlock()
			if known {
				continue
			}
			ls.send(logItem{info: fmt.Sprintf("new pod %s: following it", ev.pod.name)})
			_ = ls.addPod(ev.pod, true, false)
		}
	}
}

// logPods resolves refs (pods, or workloads expanded through the `pods` Relation) into a
// de-duplicated pod list, in order. With a single ref its error is returned as is; with several,
// a failing ref becomes a source error and the others still stream. With follow, the workloads'
// pod lists stay watched and their later changes arrive on events (nil when no ref is a workload).
func (s *Server) logPods(ctx context.Context, kctx string, refs []*ketuiv1.ResourceRef, follow bool) ([]podKey, <-chan podEvent, []string, error) {
	seen := map[podKey]bool{}
	var pods []podKey
	var errs []string
	var watches []<-chan podEvent
	for _, r := range refs {
		var got []podKey
		if r.GetKind().GetGroup() == "" && r.GetKind().GetKind() == "Pod" {
			got = []podKey{{r.GetNamespace(), r.GetName()}}
		} else {
			rr := r
			if rr.GetContext() == "" {
				rr = &ketuiv1.ResourceRef{Context: kctx, Kind: r.GetKind(), Namespace: r.GetNamespace(), Name: r.GetName(), Uid: r.GetUid()}
			}
			var evs <-chan podEvent
			var err error
			got, evs, err = s.relatedPods(ctx, rr, follow)
			if err != nil {
				if len(refs) == 1 {
					return nil, nil, nil, err
				}
				errs = append(errs, fmt.Sprintf("%s/%s: %v", r.GetKind().GetKind(), r.GetName(), err))
				continue
			}
			if evs != nil {
				watches = append(watches, evs)
			}
		}
		for _, p := range got {
			if !seen[p] {
				seen[p] = true
				pods = append(pods, p)
			}
		}
	}
	return pods, mergePodEvents(ctx, watches), errs, nil
}

func mergePodEvents(ctx context.Context, chans []<-chan podEvent) <-chan podEvent {
	switch len(chans) {
	case 0:
		return nil
	case 1:
		return chans[0]
	}
	out := make(chan podEvent)
	var wg sync.WaitGroup
	for _, ch := range chans {
		wg.Add(1)
		go func(ch <-chan podEvent) {
			defer wg.Done()
			for ev := range ch {
				select {
				case out <- ev:
				case <-ctx.Done():
					return
				}
			}
		}(ch)
	}
	go func() {
		wg.Wait()
		close(out)
	}()
	return out
}

// relatedPods lists the pods of a workload through the Manager's `pods` Relation. With keep, the
// watch stays open after its snapshot and later additions/deletions arrive on the returned channel.
func (s *Server) relatedPods(ctx context.Context, ref *ketuiv1.ResourceRef, keep bool) ([]podKey, <-chan podEvent, error) {
	wctx, cancel := context.WithCancel(ctx)
	ch, err := s.opts.Manager.Watch(wctx, &ketuiv1.WatchRequest{
		Context:  ref.GetContext(),
		Selector: &ketuiv1.WatchRequest_Related{Related: &ketuiv1.RelatedSelector{From: ref, Relation: "pods"}},
	})
	if err != nil {
		cancel()
		return nil, nil, toConnect(err)
	}
	timeout := time.NewTimer(15 * time.Second)
	defer timeout.Stop()
	seen := map[podKey]bool{}
	var out []podKey
	done := func() ([]podKey, <-chan podEvent, error) {
		if !keep {
			cancel()
			return out, nil, nil
		}
		return out, forwardPodEvents(wctx, cancel, ch), nil
	}
	for {
		select {
		case <-ctx.Done():
			cancel()
			return nil, nil, ctx.Err()
		case <-timeout.C:
			return done() // best effort: whatever arrived before the timeout
		case ev, ok := <-ch:
			if !ok {
				cancel()
				return out, nil, nil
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
			case ketuiv1.WatchEvent_TYPE_DELETED:
				for _, sm := range ev.GetSummaries() {
					k := podKey{sm.GetRef().GetNamespace(), sm.GetRef().GetName()}
					if seen[k] {
						delete(seen, k)
						out = slices.DeleteFunc(out, func(p podKey) bool { return p == k })
					}
				}
			case ketuiv1.WatchEvent_TYPE_SYNCED:
				return done()
			case ketuiv1.WatchEvent_TYPE_STATUS:
				st := ev.GetStatus()
				var code connect.Code
				switch st.GetCode() {
				case ketuiv1.StreamStatus_CODE_FORBIDDEN:
					code = connect.CodePermissionDenied
				case ketuiv1.StreamStatus_CODE_NOT_FOUND:
					code = connect.CodeNotFound
				case ketuiv1.StreamStatus_CODE_AUTH_ERROR:
					code = connect.CodeUnauthenticated
				default:
					continue
				}
				cancel()
				return nil, nil, connect.NewError(code, errors.New(st.GetMessage()))
			}
		}
	}
}

// forwardPodEvents turns the rest of a `pods` watch into pod additions and deletions.
func forwardPodEvents(ctx context.Context, cancel context.CancelFunc, ch <-chan *ketuiv1.WatchEvent) <-chan podEvent {
	out := make(chan podEvent)
	go func() {
		defer cancel()
		defer close(out)
		emit := func(ev podEvent) bool {
			select {
			case out <- ev:
				return true
			case <-ctx.Done():
				return false
			}
		}
		for ev := range ch {
			deleted := ev.GetType() == ketuiv1.WatchEvent_TYPE_DELETED
			if !deleted && ev.GetType() != ketuiv1.WatchEvent_TYPE_ADDED && ev.GetType() != ketuiv1.WatchEvent_TYPE_MODIFIED {
				continue
			}
			for _, sm := range ev.GetSummaries() {
				if !emit(podEvent{pod: podKey{sm.GetRef().GetNamespace(), sm.GetRef().GetName()}, deleted: deleted}) {
					return
				}
			}
		}
	}()
	return out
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

// followContainer streams one container. Following, it outlives the container: when its log
// stream ends, it waits for the container to run again (a restart, or a dropped connection) and
// resumes from where it stopped; it ends when the pod is deleted. fresh = wait for the first start.
func (ls *logSession) followContainer(ctx context.Context, p podKey, container string, fresh bool) {
	req := ls.req
	opts := &corev1.PodLogOptions{
		Container:  container,
		Follow:     req.GetFollow(),
		Previous:   req.GetPrevious(),
		Timestamps: req.GetTimestamps(),
	}
	tail := req.GetTailLines()
	if tail == 0 {
		tail = defaultTailLogs
	}
	if tail > 0 {
		opts.TailLines = &tail
	}
	if since := req.GetSinceSeconds(); since > 0 {
		opts.SinceSeconds = &since
	}
	var started time.Time // StartedAt of the container instance being streamed
	if fresh {
		st, ok := ls.waitRunning(ctx, p, container, time.Time{})
		if !ok {
			return
		}
		started = st
	}
	for {
		begin := time.Now()
		end := ls.streamOnce(ctx, p, container, opts)
		if !ls.follow || ctx.Err() != nil {
			return
		}
		if time.Since(begin) < logPollMin { // a stream that ends at once is not retried in a tight loop
			select {
			case <-ctx.Done():
				return
			case <-time.After(logPollMin):
			}
		}
		st, ok := ls.waitRunning(ctx, p, container, end)
		if !ok {
			return
		}
		if !started.IsZero() && st.After(started) {
			ls.send(logItem{info: fmt.Sprintf("%s/%s restarted", p.name, container)})
		}
		started = st
		// Resume after the last streamed moment, so the tail isn't repeated.
		since := metav1.NewTime(end)
		opts.TailLines, opts.SinceSeconds, opts.SinceTime = nil, nil, &since
	}
}

// streamOnce copies one log stream into the session; it returns when the stream ends.
func (ls *logSession) streamOnce(ctx context.Context, p podKey, container string, opts *corev1.PodLogOptions) time.Time {
	send := func(it logItem) bool {
		select {
		case ls.items <- it:
			return true
		case <-ctx.Done():
			return false
		}
	}
	rc, err := ls.cl.Typed.CoreV1().Pods(p.ns).GetLogs(p.name, opts).Stream(ctx)
	if err != nil {
		if ctx.Err() == nil && !(ls.follow && apierrors.IsBadRequest(err)) { // following, "waiting to start" is waited for
			send(logItem{err: fmt.Sprintf("%s/%s: %v", p.name, container, err)})
		}
		return time.Now()
	}
	defer rc.Close()
	r := bufio.NewReaderSize(rc, 64*1024)
	for {
		text, err := r.ReadString('\n')
		if text != "" {
			text = strings.TrimRight(text, "\r\n")
			line := &ketuiv1.LogLine{Pod: p.name, Container: container, Text: text}
			if ls.req.GetTimestamps() {
				if ts, rest, ok := strings.Cut(text, " "); ok && looksLikeTimestamp(ts) {
					line.Timestamp, line.Text = ts, rest
				}
			}
			if !send(logItem{line: line}) {
				return time.Now()
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) && ctx.Err() == nil {
				send(logItem{err: fmt.Sprintf("%s/%s: %v", p.name, container, err)})
			}
			return time.Now()
		}
	}
}

// waitRunning polls the pod until the container runs, in an instance started after `after`
// unless the same instance is still running (the connection dropped). It returns false when the
// pod is deleted or the stream is cancelled.
func (ls *logSession) waitRunning(ctx context.Context, p podKey, container string, after time.Time) (time.Time, bool) {
	delay := logPollMin
	for {
		pod, err := ls.cl.Typed.CoreV1().Pods(p.ns).Get(ctx, p.name, metav1.GetOptions{})
		switch {
		case ctx.Err() != nil:
			return time.Time{}, false
		case apierrors.IsNotFound(err):
			ls.podGone(p)
			return time.Time{}, false
		case err == nil:
			for _, cs := range pod.Status.ContainerStatuses {
				if cs.Name == container && cs.State.Running != nil {
					return cs.State.Running.StartedAt.Time, true
				}
			}
		}
		select {
		case <-ctx.Done():
			return time.Time{}, false
		case <-time.After(delay):
		}
		delay = min(delay*2, logPollMax)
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
			if it.err != "" || it.info != "" {
				if err := flush(); err != nil {
					return err
				}
				if err := send(&ketuiv1.LogChunk{Error: it.err, Info: it.info}); err != nil {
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
