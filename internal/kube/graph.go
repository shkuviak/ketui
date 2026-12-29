package kube

import (
	"context"
	"fmt"
	"sort"
	"strings"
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

// buildGraph runs the BFS from root up to depth. It also returns what the graph reads.
func (cs *ctxState) buildGraph(ctx context.Context, root node, depth int, namespaces []string) (*ketuiv1.Graph, reads) {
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
	var rd reads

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
			rd.add(r.reads)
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
	return g, rd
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
	l, err := newLive(ctx, m, cs)
	if err != nil {
		return nil, err
	}
	s := &graphStream{live: l, ki: ki, req: req, out: make(chan *ketuiv1.Graph, 4)}
	go func() {
		defer close(s.out)
		s.run(s, graphDebounce)
	}()
	return s.out, nil
}

// graphStream keeps a graph up to date.
type graphStream struct {
	*live
	ki     *kindInfo
	req    *ketuiv1.WatchGraphRequest
	out    chan *ketuiv1.Graph
	lastFP string // fingerprint of the graph sent last
}

func (s *graphStream) start() bool {
	s.follow(func(change) bool { return true })
	s.leases.addFixed(s.cs.acquireKind(s.ki, ""))
	return true
}

// build returns the graph, and what it still lacks.
func (s *graphStream) build() (g *ketuiv1.Graph, stage loadStage) {
	root := s.req.GetRoot()
	stage = s.read(func() (rd reads) {
		from, ok := s.cs.findObject(s.ki.gvr, root.GetNamespace(), root.GetName(), root.GetUid())
		if !ok {
			g = &ketuiv1.Graph{RootUid: root.GetUid()}
			return reads{}
		}
		g, rd = s.cs.buildGraph(s.ctx, from, int(s.req.GetDepth()), s.req.GetNamespaces())
		return rd
	})
	return g, stage
}

func (s *graphStream) send(g *ketuiv1.Graph) bool {
	select {
	case s.out <- g:
		s.lastFP = graphFingerprint(g)
		return true
	case <-s.ctx.Done():
		return false
	}
}

// first waits for the objects that specs name; those found through `owned` candidates come in later graphs.
func (s *graphStream) first() bool {
	g, stage := s.build()
	return stage >= loadingSoft && s.send(g)
}

func (s *graphStream) update() {
	if g, _ := s.build(); graphFingerprint(g) != s.lastFP {
		s.send(g)
	}
}

// dropped: a Graph has no status, its stream just ends.
func (s *graphStream) dropped(*ketuiv1.StreamStatus) {}
