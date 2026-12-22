package kube

import (
	"context"
	"slices"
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
	// maxEarlyRest is how many objects of all namespaces may be left after the first page for the
	// others to be read too, instead of waiting for the informer.
	maxEarlyRest = 2000
)

// earlyRows lists the objects in a Watch's scope while the kind's informer is still loading the whole
// cluster: every object of the namespaces in scope, or, when the scope is all namespaces, every object of a small
// kind and one page of a big one (the informer is already reading the rest). It is best-effort: an error leaves the rows, and the
// error's STATUS, to the informer.
type earlyRows struct {
	cancel     context.CancelFunc
	remembered []*ketuiv1.Summary // the last first page, to show until the live one arrives

	mu       sync.Mutex
	rows     []*ketuiv1.Summary // every row so far
	complete bool
}

// startEarlyRows lists in the background, one namespace after the other ("" = all namespaces), and
// calls ready whenever rows can be taken.
func (cs *ctxState) startEarlyRows(ctx context.Context, ki *kindInfo, namespaces []string, sel labels.Selector, ready func()) *earlyRows {
	ctx, cancel := context.WithCancel(ctx)
	e := &earlyRows{cancel: cancel}
	key := pageKeyOf(ki, namespaces)
	if last, ok := cs.pages.get(key, cs.m.clock.Now(), firstPageTTL); ok && sel.Empty() {
		e.remembered = last
	}
	go func() {
		var first []*ketuiv1.Summary
		for i, ns := range namespaces {
			opts := metav1.ListOptions{Limit: firstPageLimit, LabelSelector: sel.String()}
			for more := true; more; {
				rows, rest, err := cs.listEarly(ctx, ki, ns, opts)
				if err != nil {
					return
				}
				if opts.Continue == "" {
					first = append(first, rows...)
				}
				if last := i == len(namespaces)-1; last && opts.Continue == "" && sel.Empty() {
					cs.pages.put(key, first, cs.m.clock.Now())
				}
				more = rest.next != "" && (ns != "" || rest.left != nil && *rest.left <= maxEarlyRest)
				e.put(rows, rest.next == "" && i == len(namespaces)-1)
				ready()
				opts.Limit, opts.Continue = nextPageLimit, rest.next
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

// take returns the rows listed so far (the remembered ones before that), and whether they are the
// whole scope.
func (e *earlyRows) take() (rows []*ketuiv1.Summary, complete bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.rows == nil && !e.complete {
		return e.remembered, false
	}
	return slices.Clone(e.rows), e.complete
}

// listEarly reads one page of a kind in one namespace, as Summaries.
func (cs *ctxState) listEarly(ctx context.Context, ki *kindInfo, ns string, opts metav1.ListOptions) (rows []*ketuiv1.Summary, rest restOfList, err error) {
	cl, err := cs.clients()
	if err != nil {
		return nil, restOfList{}, err
	}
	objs, rest, err := cl.listPage(ctx, ki.gvr, ns, opts)
	if err != nil {
		return nil, restOfList{}, err
	}
	cs.readColumns(ctx, cl, ki)
	for _, obj := range objs {
		if s, err := summarize(cs.name, ki, obj); err == nil {
			rows = append(rows, s)
		}
	}
	return rows, rest, nil
}
