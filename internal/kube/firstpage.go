package kube

import (
	"context"
	"sync"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"

	ketuiv1 "ketui/gen/ketui/v1"
)

const (
	// firstPageLimit is how many objects the first page of a namespace holds: more than a Pane shows,
	// and quick on a slow link.
	firstPageLimit = 100
	// nextPageLimit is the size of the pages after it.
	nextPageLimit = 500
)

// earlyRows lists the objects in a Watch's scope while the kind's informer is still loading the whole
// cluster: every object of the namespaces in scope, or one page when the scope is all namespaces (the
// informer is already reading the rest). It is best-effort: an error leaves the rows, and the
// error's STATUS, to the informer.
type earlyRows struct {
	cancel context.CancelFunc

	mu       sync.Mutex
	rows     []*ketuiv1.Summary
	complete bool
}

// startEarlyRows lists in the background, one namespace after the other ("" = all namespaces), and
// calls ready whenever rows can be taken.
func (cs *ctxState) startEarlyRows(ctx context.Context, ki *kindInfo, namespaces []string, sel labels.Selector, ready func()) *earlyRows {
	ctx, cancel := context.WithCancel(ctx)
	e := &earlyRows{cancel: cancel}
	go func() {
		for i, ns := range namespaces {
			opts := metav1.ListOptions{Limit: firstPageLimit, LabelSelector: sel.String()}
			for more := true; more; {
				rows, next, err := cs.listEarly(ctx, ki, ns, opts)
				if err != nil {
					return
				}
				more = next != "" && ns != ""
				e.put(rows, next == "" && i == len(namespaces)-1)
				ready()
				opts.Limit, opts.Continue = nextPageLimit, next
			}
		}
	}()
	return e
}

// stop ends the listing. Safe to call more than once.
func (e *earlyRows) stop() { e.cancel() }

func (e *earlyRows) put(rows []*ketuiv1.Summary, complete bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.rows = append(e.rows, rows...)
	e.complete = complete
}

// take returns the rows listed since the last call, and whether they complete the scope.
func (e *earlyRows) take() (rows []*ketuiv1.Summary, complete bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	rows, e.rows = e.rows, nil
	return rows, e.complete
}

// listEarly reads one page of a kind in one namespace, as Summaries.
func (cs *ctxState) listEarly(ctx context.Context, ki *kindInfo, ns string, opts metav1.ListOptions) (rows []*ketuiv1.Summary, next string, err error) {
	cl, err := cs.clients()
	if err != nil {
		return nil, "", err
	}
	objs, next, err := cl.listPage(ctx, ki.gvr, ns, opts)
	if err != nil {
		return nil, "", err
	}
	for _, obj := range objs {
		if s, err := summarize(cs.name, ki, obj); err == nil {
			rows = append(rows, s)
		}
	}
	return rows, next, nil
}
