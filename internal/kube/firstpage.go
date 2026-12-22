package kube

import (
	"context"
	"sync"

	"k8s.io/apimachinery/pkg/labels"

	ketuiv1 "ketui/gen/ketui/v1"
)

// firstPageLimit is how many objects of each namespace a first page holds: more than a Pane shows.
const firstPageLimit = 500

// firstPage lists the first objects of a kind in a Watch's scope while the kind's informer is still
// loading the whole cluster, so the Pane has rows early. It is best-effort: an error leaves the
// rows, and the error's STATUS, to the informer.
type firstPage struct {
	cancel context.CancelFunc

	mu   sync.Mutex
	rows []*ketuiv1.Summary
}

// startFirstPage lists in the background, one namespace after the other ("" = all namespaces), and
// calls ready whenever rows can be taken.
func (cs *ctxState) startFirstPage(ctx context.Context, ki *kindInfo, namespaces []string, sel labels.Selector, ready func()) *firstPage {
	ctx, cancel := context.WithCancel(ctx)
	p := &firstPage{cancel: cancel}
	go func() {
		for _, ns := range namespaces {
			rows, err := cs.listFirst(ctx, ki, ns, sel)
			if err != nil {
				return
			}
			p.put(rows)
			ready()
		}
	}()
	return p
}

// stop ends the listing. Safe to call more than once.
func (p *firstPage) stop() { p.cancel() }

func (p *firstPage) put(rows []*ketuiv1.Summary) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.rows = append(p.rows, rows...)
}

// take returns the rows listed since the last call.
func (p *firstPage) take() []*ketuiv1.Summary {
	p.mu.Lock()
	defer p.mu.Unlock()
	rows := p.rows
	p.rows = nil
	return rows
}

// listFirst reads the first objects of a kind in one namespace, as Summaries.
func (cs *ctxState) listFirst(ctx context.Context, ki *kindInfo, ns string, sel labels.Selector) ([]*ketuiv1.Summary, error) {
	cl, err := cs.clients()
	if err != nil {
		return nil, err
	}
	objs, err := cl.listPage(ctx, ki.gvr, ns, sel, firstPageLimit)
	if err != nil {
		return nil, err
	}
	rows := make([]*ketuiv1.Summary, 0, len(objs))
	for _, obj := range objs {
		if s, err := summarize(cs.name, ki, obj); err == nil {
			rows = append(rows, s)
		}
	}
	return rows, nil
}
