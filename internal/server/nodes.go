package server

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/kubectl/pkg/drain"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Node maintenance (technical-specs §7.3): cordon, uncordon and drain with kubectl's own drain
// library, so the behaviour matches `kubectl drain --ignore-daemonsets`.

const (
	defaultDrainTimeout = 5 * time.Minute
	maxDrainTimeout     = time.Hour
)

func nodeRef(ref *ketuiv1.ResourceRef) error {
	if ref == nil || ref.GetContext() == "" || ref.GetName() == "" {
		return invalidArg("ref with context and name is required")
	}
	if k := ref.GetKind(); k.GetGroup() != "" || k.GetKind() != "Node" {
		return invalidArg("only Nodes can be cordoned or drained")
	}
	return nil
}

// Cordon marks a Node unschedulable, or schedulable again. Protection is checked by the
// interceptor (CordonRequest carries ref and confirm_name).
func (s *Server) Cordon(ctx context.Context, req *connect.Request[ketuiv1.CordonRequest]) (*connect.Response[ketuiv1.CordonResponse], error) {
	ref := req.Msg.GetRef()
	if err := nodeRef(ref); err != nil {
		return nil, err
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	node, err := cl.Typed.CoreV1().Nodes().Get(ctx, ref.GetName(), getOpts)
	if err != nil {
		return nil, toConnect(err)
	}
	c := drain.NewCordonHelper(node)
	if !c.UpdateIfRequired(req.Msg.GetUnschedulable()) {
		return connect.NewResponse(&ketuiv1.CordonResponse{}), nil
	}
	if err, patchErr := c.PatchOrReplaceWithContext(ctx, cl.Typed, false); err != nil {
		if patchErr != nil {
			err = fmt.Errorf("%w (merge patch: %v)", err, patchErr)
		}
		return nil, toConnect(err)
	}
	return connect.NewResponse(&ketuiv1.CordonResponse{Changed: true}), nil
}

// drainOutput collects output lines from the drain helper (it writes from several goroutines)
// for the stream sender.
type drainOutput struct {
	mu  sync.Mutex
	out chan<- cmdChunk
	err bool
}

func (w *drainOutput) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.out <- cmdChunk{text: string(p), stderr: w.err}
	return len(p), nil
}

// Drain cordons a Node, then evicts its pods and waits until they are gone.
func (s *Server) Drain(ctx context.Context, req *connect.Request[ketuiv1.DrainRequest], stream *connect.ServerStream[ketuiv1.RunCommandEvent]) error {
	m := req.Msg
	ref := m.GetRef()
	if err := nodeRef(ref); err != nil {
		return err
	}
	// A server stream: the unary protection interceptor doesn't see it.
	if err := s.checkProtection(ref.GetContext(), ref.GetName(), m.GetConfirmName()); err != nil {
		return err
	}
	timeout := defaultDrainTimeout
	if t := m.GetTimeoutSeconds(); t > 0 {
		timeout = min(time.Duration(t)*time.Second, maxDrainTimeout)
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return toConnect(err)
	}
	node, err := cl.Typed.CoreV1().Nodes().Get(ctx, ref.GetName(), getOpts)
	if err != nil {
		return toConnect(err)
	}

	argv := []string{"drain", node.Name, "--ignore-daemonsets"}
	if m.GetDeleteEmptydirData() {
		argv = append(argv, "--delete-emptydir-data")
	}
	if m.GetForce() {
		argv = append(argv, "--force")
	}
	grace := -1 // each pod's own terminationGracePeriodSeconds
	if g := m.GetGracePeriodSeconds(); g > 0 {
		grace = int(g)
		argv = append(argv, fmt.Sprintf("--grace-period=%d", g))
	}
	argv = append(argv, "--timeout="+timeout.String(), "--context="+ref.GetContext())
	if err := stream.Send(&ketuiv1.RunCommandEvent{Event: &ketuiv1.RunCommandEvent_Started{Started: &ketuiv1.CommandStarted{Argv: argv}}}); err != nil {
		return err
	}

	start := s.opts.Now()
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	chunks := make(chan cmdChunk, 64)
	stdout, stderr := &drainOutput{out: chunks}, &drainOutput{out: chunks, err: true}
	h := &drain.Helper{
		Ctx:                 runCtx,
		Client:              cl.Typed,
		Force:               m.GetForce(),
		GracePeriodSeconds:  grace,
		IgnoreAllDaemonSets: true,
		DeleteEmptyDirData:  m.GetDeleteEmptydirData(),
		Timeout:             timeout,
		Out:                 stdout,
		ErrOut:              stderr,
		OnPodDeletedOrEvicted: func(pod *corev1.Pod, usingEviction bool) {
			verb := "deleted"
			if usingEviction {
				verb = "evicted"
			}
			fmt.Fprintf(stdout, "pod/%s %s (namespace %s)\n", pod.Name, verb, pod.Namespace)
		},
	}
	log := s.log.With("context", ref.GetContext(), "node", node.Name)
	log.Info("drain started", "argv", argv)

	var drainErr error
	go func() {
		defer close(chunks)
		drainErr = runDrain(h, node, stdout, stderr)
	}()
	var sendErr error
	for ch := range chunks {
		if sendErr != nil {
			continue // keep draining the channel so the helper never blocks
		}
		sendErr = stream.Send(&ketuiv1.RunCommandEvent{Event: &ketuiv1.RunCommandEvent_Output{Output: &ketuiv1.CommandOutput{Text: ch.text, Stderr: ch.stderr}}})
		if sendErr != nil {
			cancel()
		}
	}
	code, msg := 0, ""
	switch {
	case ctx.Err() != nil || sendErr != nil:
		code, msg = -1, "cancelled"
	case drainErr != nil:
		code, msg = 1, drainErr.Error()
	}
	log.Info("drain ended", "code", code, "err", msg, "duration", s.opts.Now().Sub(start).Round(time.Millisecond))
	if sendErr != nil {
		return sendErr
	}
	return stream.Send(&ketuiv1.RunCommandEvent{Event: &ketuiv1.RunCommandEvent_Exit{Exit: &ketuiv1.CommandExit{
		Code: int32(code), Error: msg, DurationMs: s.opts.Now().Sub(start).Milliseconds(),
	}}})
}

// runDrain is kubectl's drain sequence (cordon, list, evict, wait), with readable progress.
func runDrain(h *drain.Helper, node *corev1.Node, stdout, stderr *drainOutput) error {
	c := drain.NewCordonHelper(node)
	if c.UpdateIfRequired(true) {
		if err, patchErr := c.PatchOrReplaceWithContext(h.Ctx, h.Client, false); err != nil {
			if patchErr != nil {
				return fmt.Errorf("cordon: %w (merge patch: %v)", err, patchErr)
			}
			return fmt.Errorf("cordon: %w", err)
		}
		fmt.Fprintf(stdout, "node/%s cordoned\n", node.Name)
	} else {
		fmt.Fprintf(stdout, "node/%s already cordoned\n", node.Name)
	}
	list, errs := h.GetPodsForDeletion(node.Name)
	if len(errs) > 0 {
		msgs := make([]string, len(errs))
		for i, e := range errs {
			msgs[i] = e.Error()
		}
		fmt.Fprintf(stderr, "cannot drain node/%s (it stays cordoned):\n  %s\n", node.Name, strings.Join(msgs, "\n  "))
		return errors.New("cannot drain: " + strings.Join(msgs, "; "))
	}
	if w := list.Warnings(); w != "" {
		fmt.Fprintf(stderr, "WARNING: %s\n", w)
	}
	pods := list.Pods()
	if len(pods) == 0 {
		fmt.Fprintf(stdout, "no pods to evict\n")
	} else {
		fmt.Fprintf(stdout, "evicting %d pod(s)\n", len(pods))
	}
	if err := h.DeleteOrEvictPods(pods); err != nil {
		return err
	}
	fmt.Fprintf(stdout, "node/%s drained\n", node.Name)
	return nil
}
