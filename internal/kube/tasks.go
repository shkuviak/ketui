package kube

import (
	"errors"
	"io"
	"net/http"

	"k8s.io/client-go/rest"

	"ketui/internal/diag"
)

// What the engine records for the diagnostics (Options.Tasks): the first load of each informer,
// discovery, every request, and the requests that wait for their turn.

func (cs *ctxState) beginLoad(key informerKey) *diag.Task {
	return cs.m.opts.Tasks.Begin(diag.Work{
		Kind: diag.Load, Context: cs.name, Subject: key.gvr.GroupResource().String(), Namespace: key.ns, MetadataOnly: key.meta,
	})
}

func (cs *ctxState) beginDiscovery() *diag.Task {
	return cs.m.opts.Tasks.Begin(diag.Work{Kind: diag.Discovery, Context: cs.name})
}

// trackWaits is the onWait of a Context's scheduler.
func (m *manager) trackWaits(contextName string) func(Priority) (over func()) {
	return func(p Priority) func() {
		task := m.opts.Tasks.Begin(diag.Work{Kind: diag.Queued, Context: contextName, Priority: p.String()})
		return func() { task.End(nil) }
	}
}

// trackRequests records every request of the clients built from the config as a task.
func (m *manager) trackRequests(contextName string, cfg *rest.Config) {
	if m.opts.Tasks == nil {
		return
	}
	cfg.Wrap(func(rt http.RoundTripper) http.RoundTripper {
		return &trackedTransport{tasks: m.opts.Tasks, context: contextName, next: rt}
	})
}

// trackedTransport records requests from the moment they are sent until their answer is read. A
// watch, a followed log or an exec session is over once its answer starts: it then lasts by design.
type trackedTransport struct {
	tasks   *diag.Tasks
	context string
	next    http.RoundTripper
}

func (t *trackedTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	// The path only: a query can hold what the user typed (an exec's command).
	task := t.tasks.Begin(diag.Work{
		Kind: diag.Request, Context: t.context, Subject: r.Method + " " + r.URL.Path, Priority: priorityFunc(r.Context())().String(),
	})
	res, err := t.next.RoundTrip(r)
	switch {
	case err != nil:
		task.End(err)
	case res.StatusCode >= http.StatusBadRequest:
		task.End(errors.New(res.Status))
	case res.StatusCode == http.StatusSwitchingProtocols || lastsByDesign(r) || res.Body == nil:
		task.End(nil)
	default:
		res.Body = &trackedBody{ReadCloser: res.Body, task: task}
	}
	return res, err
}

// WrappedRoundTripper lets client-go find the TLS settings under the wrapper.
func (t *trackedTransport) WrappedRoundTripper() http.RoundTripper { return t.next }

func lastsByDesign(r *http.Request) bool {
	q := r.URL.Query()
	return q.Get("watch") == "true" || q.Get("follow") == "true"
}

// trackedBody ends the task of a request once its answer is read or given up.
type trackedBody struct {
	io.ReadCloser
	task *diag.Task
}

func (b *trackedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	switch {
	case errors.Is(err, io.EOF):
		b.task.End(nil)
	case err != nil:
		b.task.End(err)
	}
	return n, err
}

func (b *trackedBody) Close() error {
	b.task.End(nil)
	return b.ReadCloser.Close()
}
