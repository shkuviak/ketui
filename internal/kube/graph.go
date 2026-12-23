package kube

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/types"

	ketuiv1 "ketui/gen/ketui/v1"
)

const (
	graphDebounce     = 250 * time.Millisecond
	graphMaxNodes     = 300
	graphDefaultDepth = 2
)

// graphRelations are followed by the graph BFS (events are not).
var graphRelations = []string{relOwner, relOwned, relPods, relServices, relNode, relConfigMaps, relSecrets, relPVCs, relPV}

// buildGraph runs the BFS from root up to depth. It also returns the informers the graph
// depends on, and the best-effort ones (metadata-only `owned` candidates).
func (cs *ctxState) buildGraph(ctx context.Context, root node, depth int, namespaces []string) (*ketuiv1.Graph, []informerKey, []informerKey) {
	if depth <= 0 {
		depth = graphDefaultDepth
	}
	scope := map[string]bool{}
	for _, n := range namespaces {
		if n != "" {
			scope[n] = true
		}
	}
	g := &ketuiv1.Graph{RootUid: string(root.uid())}
	index := map[types.UID]bool{}
	edges := map[[2]types.UID]bool{}
	var needs, soft []informerKey

	addNode := func(n node, d int) bool {
		if index[n.uid()] {
			return true
		}
		if len(g.Nodes) >= graphMaxNodes {
			return false
		}
		index[n.uid()] = true
		ns := n.sum.GetRef().GetNamespace()
		g.Nodes = append(g.Nodes, &ketuiv1.GraphNode{
			Summary:    n.sum,
			OutOfScope: len(scope) > 0 && ns != "" && !scope[ns],
			Depth:      int32(d),
		})
		return true
	}
	addEdge := func(from, to types.UID, rel string) {
		a, b := from, to
		if b < a {
			a, b = b, a
		}
		pair := [2]types.UID{a, b}
		if from == to || edges[pair] {
			return
		}
		edges[pair] = true
		g.Edges = append(g.Edges, &ketuiv1.GraphEdge{FromUid: string(from), ToUid: string(to), Relation: rel})
	}

	type item struct {
		n node
		d int
	}
	addNode(root, 0)
	queue := []item{{root, 0}}
	for len(queue) > 0 {
		it := queue[0]
		queue = queue[1:]
		if it.d >= depth {
			continue
		}
		gk := it.n.ci.ki.gvk.GroupKind()
		for _, rel := range graphRelations {
			if !relationApplies(gk, rel) {
				continue
			}
			r := cs.evalRelation(ctx, it.n, rel)
			needs = append(needs, r.needs...)
			if _, ok := linkRelationOf(gk, rel); ok {
				// The first graph has the named objects: it waits for them, unless they can't be read.
				pending, done := cs.pendingKeys(r.soft)
				needs, soft = append(needs, pending...), append(soft, done...)
			} else {
				soft = append(soft, r.soft...)
			}
			for _, m := range r.members {
				known := index[m.uid()]
				if !addNode(m, it.d+1) {
					continue // capped
				}
				addEdge(it.n.uid(), m.uid(), rel)
				if !known {
					queue = append(queue, item{m, it.d + 1})
				}
			}
		}
	}
	pruneRedundantEdges(g)
	return g, needs, soft
}

// pendingKeys splits informers into those that may still load, and those that did or failed.
func (cs *ctxState) pendingKeys(keys []informerKey) (pending, done []informerKey) {
	for _, k := range keys {
		if ci := cs.runningInformer(k); ci != nil && (ci.isSynced() || ci.getStatus() != nil) {
			done = append(done, k)
		} else {
			pending = append(pending, k)
		}
	}
	return pending, done
}

// graphFingerprint changes whenever anything visible in the graph changes.
func graphFingerprint(g *ketuiv1.Graph) string {
	var parts []string
	for _, n := range g.GetNodes() {
		s := n.GetSummary()
		// Status, field count and detail catch a metadata-only Summary upgraded to a full one.
		parts = append(parts, fmt.Sprintf("n|%s|%s|%d|%s|%d|%v|%v|%d", s.GetRef().GetUid(), s.GetResourceVersion(), s.GetHealth(),
			s.GetStatus(), len(s.GetFields()), s.GetDetail() != nil, n.GetOutOfScope(), n.GetDepth()))
	}
	for _, e := range g.GetEdges() {
		parts = append(parts, "e|"+e.GetFromUid()+"|"+e.GetToUid()+"|"+e.GetRelation())
	}
	sort.Strings(parts)
	return g.GetRootUid() + "\n" + strings.Join(parts, "\n")
}

func (m *manager) WatchGraph(ctx context.Context, req *ketuiv1.WatchGraphRequest) (<-chan *ketuiv1.Graph, error) {
	root := req.GetRoot()
	cs, err := m.ctxState(root.GetContext())
	if err != nil {
		return nil, err
	}
	ki, err := cs.resolve(ctx, root.GetKind())
	if err != nil {
		return nil, err
	}
	if err := cs.acquire(); err != nil {
		return nil, err
	}
	out := make(chan *ketuiv1.Graph, 4)
	go m.runGraph(ctx, cs, ki, req, out)
	return out, nil
}

func (m *manager) runGraph(ctx context.Context, cs *ctxState, ki *kindInfo, req *ketuiv1.WatchGraphRequest, out chan *ketuiv1.Graph) {
	leases := newLeaseSet(cs)
	var (
		mu      sync.Mutex
		changed bool
	)
	signal := make(chan struct{}, 1)
	flush := make(chan struct{}, 1)
	unsub := cs.subscribe(func(change) {
		mu.Lock()
		changed = true
		mu.Unlock()
		select {
		case signal <- struct{}{}:
		default:
		}
	})
	var timer Timer
	defer func() {
		unsub()
		if timer != nil {
			timer.Stop()
		}
		leases.releaseAll()
		cs.release()
		close(out)
	}()
	leases.addFixed(cs.acquireKind(ki, ""))
	root := req.GetRoot()

	build := func() *ketuiv1.Graph {
		mu.Lock()
		changed = false
		mu.Unlock()
		rn, ok := cs.findObject(ki.gvr, root.GetNamespace(), root.GetName(), root.GetUid())
		if !ok {
			leases.setDynamic(nil)
			return &ketuiv1.Graph{RootUid: root.GetUid()}
		}
		g, needs, soft := cs.buildGraph(ctx, rn, int(req.GetDepth()), req.GetNamespaces())
		leases.setDynamic(needs, soft...)
		return g
	}
	send := func(g *ketuiv1.Graph) bool {
		select {
		case out <- g:
			return true
		case <-ctx.Done():
			return false
		}
	}

	lastFP := ""
	sentOnce := false
	// The first graph goes out once the hard needs synced; members found through `owned`
	// candidates (soft) arrive in later graphs as their informers sync.
	tryInitial := func() bool {
		g := build()
		if hard, _ := leases.syncState(); !hard {
			return true
		}
		sentOnce = true
		lastFP = graphFingerprint(g)
		return send(g)
	}
	if !tryInitial() {
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-cs.done:
			return
		case <-signal:
			if !sentOnce {
				if !tryInitial() {
					return
				}
				continue
			}
			if timer == nil {
				timer = m.clock.AfterFunc(graphDebounce, func() {
					select {
					case flush <- struct{}{}:
					default:
					}
				})
			}
		case <-flush:
			timer = nil
			mu.Lock()
			c := changed
			mu.Unlock()
			if !c {
				continue
			}
			g := build()
			if fp := graphFingerprint(g); fp != lastFP {
				lastFP = fp
				if !send(g) {
					return
				}
			}
		}
	}
}
