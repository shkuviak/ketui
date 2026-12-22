package kube

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

const (
	// firstPageTTL is how long a first page can still be shown while the live one is on its way.
	firstPageTTL = 5 * time.Minute
	// firstPageFresh is how long a first page isn't worth prefetching again.
	firstPageFresh = time.Minute
	// maxPrefetchKinds and maxPrefetchNamespaces bound what one Prefetch asks of a cluster.
	maxPrefetchKinds      = 40
	maxPrefetchNamespaces = 3
)

// firstPages are the last first pages of a Context's kinds, by scope. A Watch that has to load its
// kind shows them at once, then corrects them.
type firstPages struct {
	mu    sync.Mutex
	pages map[pageKey]page
}

type pageKey struct {
	gvr   schema.GroupVersionResource
	scope string
}

type page struct {
	rows []*ketuiv1.Summary
	at   time.Time
}

func pageKeyOf(ki *kindInfo, namespaces []string) pageKey {
	sorted := slices.Sorted(slices.Values(namespaces))
	return pageKey{gvr: ki.gvr, scope: strings.Join(sorted, ",")}
}

// get returns a page younger than maxAge.
func (f *firstPages) get(key pageKey, now time.Time, maxAge time.Duration) ([]*ketuiv1.Summary, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p, ok := f.pages[key]
	if !ok || now.Sub(p.at) >= maxAge {
		return nil, false
	}
	return p.rows, true
}

func (f *firstPages) put(key pageKey, rows []*ketuiv1.Summary, now time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pages == nil {
		f.pages = map[pageKey]page{}
	}
	for k, old := range f.pages { // keep the cache small
		if now.Sub(old.at) >= firstPageTTL {
			delete(f.pages, k)
		}
	}
	f.pages[key] = page{rows: rows, at: now}
}

func (f *firstPages) clear() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pages = nil
}

// Prefetch reads the first page of kinds the user may open next, one request at a time, in the
// background (PriorityBackground). It never warms a Context, and errors are left to the Watch that opens the kind.
func (m *manager) Prefetch(contextName string, namespaces []string, kinds []*ketuiv1.KindRef) error {
	cs, err := m.ctxState(contextName)
	if err != nil {
		return err
	}
	if !cs.isWarm() || len(namespaces) > maxPrefetchNamespaces {
		return nil
	}
	ctx, cancel := context.WithCancel(WithPriority(context.Background(), PriorityBackground))
	go func() {
		defer cancel()
		cs.prefetching.Lock()
		defer cs.prefetching.Unlock()
		for _, k := range kinds[:min(len(kinds), maxPrefetchKinds)] {
			if cs.isShutdown() || !cs.isWarm() {
				return
			}
			cs.prefetchKind(ctx, namespaces, k)
		}
	}()
	return nil
}

func (cs *ctxState) prefetchKind(ctx context.Context, namespaces []string, k *ketuiv1.KindRef) {
	ki, err := cs.resolve(ctx, k)
	if err != nil || !canWatch(ki) {
		return
	}
	scope := listNamespaces(namespaceSet(ki, namespaces))
	key := pageKeyOf(ki, scope)
	if _, fresh := cs.pages.get(key, cs.m.clock.Now(), firstPageFresh); fresh {
		return
	}
	if ci := cs.informer(informerKey{gvr: ki.gvr}); ci != nil && ci.isSynced() {
		return // opening it is instant already
	}
	var rows []*ketuiv1.Summary
	for _, ns := range scope {
		page, _, err := cs.listEarly(ctx, ki, ns, metav1.ListOptions{Limit: firstPageLimit, LabelSelector: labels.Everything().String()})
		if err != nil {
			return
		}
		rows = append(rows, page...)
	}
	cs.pages.put(key, rows, cs.m.clock.Now())
}
