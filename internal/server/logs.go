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

// Logs streams the logs of pods and workloads, following them if asked (technical-specs §7).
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
	if len(pods) == 1 && events == nil {
		if err := ls.addPod(pods[0], false); err != nil { // a single pod: its failure is the call's
			return toConnect(err)
		}
		pods = nil
	}
	// The rest sends to the stream, so it runs beside the reader below: there may be more than items holds.
	ls.wg.Add(1)
	go func() {
		defer ls.wg.Done()
		for _, e := range srcErrs {
			ls.send(logItem{err: e})
		}
		if len(pods) == 0 && events != nil {
			ls.send(logItem{info: "no pods yet: waiting for new ones"})
		}
		for _, p := range pods {
			ls.tryPod(p, false)
		}
		if events != nil {
			ls.watchPods(events)
		}
	}()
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
// containers may not have started yet, so it waits for them.
func (ls *logSession) addPod(p podKey, fresh bool) error {
	ls.mu.Lock()
	if _, ok := ls.pods[p]; ok {
		ls.mu.Unlock()
		return nil
	}
	pctx, cancel := context.WithCancel(ls.ctx)
	ls.pods[p] = &followedPod{cancel: cancel}
	ls.mu.Unlock()

	containers, err := ls.containers(pctx, p)
	if err != nil {
		return err
	}
	for _, c := range containers {
		ls.wg.Add(1)
		go func() {
			defer ls.wg.Done()
			ls.followContainer(pctx, p, c, fresh)
		}()
	}
	return nil
}

// tryPod is addPod for one pod among others: a failure is shown inline.
func (ls *logSession) tryPod(p podKey, fresh bool) {
	if err := ls.addPod(p, fresh); err != nil {
		ls.send(logItem{err: fmt.Sprintf("%s: %v", p.name, err)})
	}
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
			ls.tryPod(ev.pod, true)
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
			if follow {
				got, evs, err = s.followPodsOf(ctx, rr)
			} else {
				got, err = s.podsOf(ctx, rr)
			}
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

// logContainer is a container to stream.
type logContainer struct {
	name    string
	started time.Time // its instance when the stream opened (zero = not known)
}

// containers resolves the requested container name for one pod: "" = default container, "*" = every
// container.
func (ls *logSession) containers(ctx context.Context, p podKey) ([]logContainer, error) {
	want := ls.req.GetContainer()
	named := want != "" && want != "*"
	if named && !ls.follow {
		return []logContainer{{name: want}}, nil
	}
	pod, err := ls.cl.Typed.CoreV1().Pods(p.ns).Get(ctx, p.name, metav1.GetOptions{})
	if err != nil {
		if named { // only the restarts need the pod: its logs may be readable without it
			return []logContainer{{name: want}}, nil
		}
		return nil, err
	}
	var names []string
	switch {
	case named:
		names = []string{want}
	case want == "*":
		for _, c := range pod.Spec.Containers {
			names = append(names, c.Name)
		}
	default:
		names = []string{defaultContainer(pod)}
	}
	out := make([]logContainer, 0, len(names))
	for _, n := range names {
		started, _ := containerStart(pod, n)
		out = append(out, logContainer{name: n, started: started})
	}
	return out, nil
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
func (ls *logSession) followContainer(ctx context.Context, p podKey, c logContainer, fresh bool) {
	req := ls.req
	opts := &corev1.PodLogOptions{
		Container:  c.name,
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
	started := c.started // of the container instance being streamed
	if fresh {
		st, ok := ls.waitRunning(ctx, p, c.name)
		if !ok {
			return
		}
		started = st
	}
	for {
		begin := time.Now()
		end := ls.streamOnce(ctx, p, c.name, opts)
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
		st, ok := ls.waitRunning(ctx, p, c.name)
		if !ok {
			return
		}
		if !started.IsZero() && st.After(started) {
			ls.send(logItem{info: fmt.Sprintf("%s/%s restarted", p.name, c.name)})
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

// waitRunning polls the pod until the container runs, and returns when that instance started: the same one
// as before if only the connection dropped. It returns false when the pod is deleted or the stream is
// cancelled.
func (ls *logSession) waitRunning(ctx context.Context, p podKey, container string) (time.Time, bool) {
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
			if started, running := containerStart(pod, container); running {
				return started, true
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
