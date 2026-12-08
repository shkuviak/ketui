package kube

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/types"

	ketuiv1 "ketui/gen/ketui/v1"
)

const (
	// watchBatchWindow: changes are grouped for at most this long before being sent.
	watchBatchWindow = 100 * time.Millisecond
	// snapshotChunk: the initial snapshot is sent as ADDED events of at most this many Summaries.
	snapshotChunk = 500
	// watchBuffer is the capacity of a Watch's output channel.
	watchBuffer = 64
)

var (
	evAdded    = ketuiv1.WatchEvent_TYPE_ADDED
	evModified = ketuiv1.WatchEvent_TYPE_MODIFIED
	evDeleted  = ketuiv1.WatchEvent_TYPE_DELETED
	evSynced   = ketuiv1.WatchEvent_TYPE_SYNCED
	evStatus   = ketuiv1.WatchEvent_TYPE_STATUS
	codeOK     = ketuiv1.StreamStatus_CODE_OK
)

// ---------- leases ----------

// leaseSet holds the informer leases of one Watch: fixed ones for its lifetime, and dynamic
// ones that follow what a Relation currently depends on.
type leaseSet struct {
	cs    *ctxState
	mu    sync.Mutex
	fixed map[informerKey]*cachedInformer
	dyn   map[informerKey]*cachedInformer
	soft  map[informerKey]bool // dynamic leases that are best-effort (see relResult.soft)
}

func newLeaseSet(cs *ctxState) *leaseSet {
	return &leaseSet{cs: cs, fixed: map[informerKey]*cachedInformer{}, dyn: map[informerKey]*cachedInformer{},
		soft: map[informerKey]bool{}}
}

func (l *leaseSet) addFixed(ci *cachedInformer) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.fixed[ci.key]; ok {
		l.cs.releaseKey(ci)
		return
	}
	l.fixed[ci.key] = ci
}

// setDynamic leases keys and soft keys (that are not fixed) and releases dynamic leases no longer
// needed. A key in both is hard.
func (l *leaseSet) setDynamic(keys []informerKey, soft ...informerKey) {
	want := map[informerKey]bool{}
	for _, k := range soft {
		want[k] = true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.soft = map[informerKey]bool{}
	for k := range want {
		l.soft[k] = true
	}
	for _, k := range keys {
		want[k] = true
		delete(l.soft, k)
	}
	for k := range want {
		if _, ok := l.fixed[k]; ok {
			continue
		}
		if _, ok := l.dyn[k]; !ok {
			l.dyn[k] = l.cs.acquireKey(k)
		}
	}
	for k, ci := range l.dyn {
		if !want[k] {
			l.cs.releaseKey(ci)
			delete(l.dyn, k)
		}
	}
}

func (l *leaseSet) all() []*cachedInformer {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]*cachedInformer, 0, len(l.fixed)+len(l.dyn))
	for _, ci := range l.fixed {
		out = append(out, ci)
	}
	for _, ci := range l.dyn {
		out = append(out, ci)
	}
	return out
}

func (l *leaseSet) has(k informerKey) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, a := l.fixed[k]
	_, b := l.dyn[k]
	return a || b
}

func (l *leaseSet) synced() bool {
	_, all := l.syncState()
	return all
}

// syncState reports whether the hard leases synced, and whether every lease is done: soft
// leases count as done once synced, failed (status set) or stopped.
func (l *leaseSet) syncState() (hard, all bool) {
	hard, all = true, true
	for _, ci := range l.all() {
		if ci.isSynced() {
			continue
		}
		if l.isSoft(ci.key) {
			if ci.getStatus() == nil && !ci.isStopped() {
				all = false
			}
			continue
		}
		hard, all = false, false
	}
	return hard, all
}

func (l *leaseSet) isSoft(k informerKey) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, fixed := l.fixed[k]
	return !fixed && l.soft[k]
}

var statusRank = map[ketuiv1.StreamStatus_Code]int{
	ketuiv1.StreamStatus_CODE_AUTH_ERROR:   4,
	ketuiv1.StreamStatus_CODE_FORBIDDEN:    3,
	ketuiv1.StreamStatus_CODE_NOT_FOUND:    2,
	ketuiv1.StreamStatus_CODE_RECONNECTING: 1,
}

// status is the worst status of the leased informers (nil = OK).
func (l *leaseSet) status() *ketuiv1.StreamStatus {
	var worstSt *ketuiv1.StreamStatus
	for _, ci := range l.all() {
		if l.isSoft(ci.key) {
			continue
		}
		if st := ci.getStatus(); st != nil && (worstSt == nil || statusRank[st.Code] > statusRank[worstSt.Code]) {
			worstSt = st
		}
	}
	return worstSt
}

func (l *leaseSet) releaseAll() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for k, ci := range l.fixed {
		l.cs.releaseKey(ci)
		delete(l.fixed, k)
	}
	for k, ci := range l.dyn {
		l.cs.releaseKey(ci)
		delete(l.dyn, k)
	}
}

// ---------- stream ----------

// stream is the machinery shared by kind and relation Watches: change notification,
// batching, the set of Summaries already sent, and STATUS tracking.
type stream struct {
	m      *manager
	cs     *ctxState
	ctx    context.Context
	out    chan *ketuiv1.WatchEvent
	leases *leaseSet

	mu      sync.Mutex
	dirty   map[types.UID]struct{}
	changed bool

	signal chan struct{}
	flush  chan struct{}
	timer  Timer

	sent       map[types.UID]*ketuiv1.Summary
	lastStatus ketuiv1.StreamStatus_Code
	extra      *ketuiv1.StreamStatus // stream-level status (e.g. relation `from` not found)
}

func newStream(m *manager, cs *ctxState, ctx context.Context) *stream {
	return &stream{
		m: m, cs: cs, ctx: ctx,
		out:        make(chan *ketuiv1.WatchEvent, watchBuffer),
		leases:     newLeaseSet(cs),
		dirty:      map[types.UID]struct{}{},
		signal:     make(chan struct{}, 1),
		flush:      make(chan struct{}, 1),
		sent:       map[types.UID]*ketuiv1.Summary{},
		lastStatus: codeOK,
	}
}

func (s *stream) poke() {
	select {
	case s.signal <- struct{}{}:
	default:
	}
}

func (s *stream) send(ev *ketuiv1.WatchEvent) bool {
	select {
	case s.out <- ev:
		return true
	case <-s.ctx.Done():
		return false
	}
}

func (s *stream) sendBatch(t ketuiv1.WatchEvent_Type, sums []*ketuiv1.Summary) bool {
	for len(sums) > 0 {
		n := min(len(sums), snapshotChunk)
		if !s.send(&ketuiv1.WatchEvent{Type: t, Summaries: sums[:n]}) {
			return false
		}
		sums = sums[n:]
	}
	return true
}

// emitStatus sends a STATUS event when the stream's aggregated status changed.
func (s *stream) emitStatus() bool {
	st := s.extra
	if ls := s.leases.status(); ls != nil && (st == nil || statusRank[ls.Code] > statusRank[st.Code]) {
		st = ls
	}
	if st == nil {
		st = &ketuiv1.StreamStatus{Code: codeOK}
	}
	if st.Code == s.lastStatus {
		return true
	}
	s.lastStatus = st.Code
	return s.send(&ketuiv1.WatchEvent{Type: evStatus, Status: &ketuiv1.StreamStatus{Code: st.Code, Message: st.Message}})
}

// sendSnapshot sends the initial set as ADDED batches followed by one SYNCED.
func (s *stream) sendSnapshot(set []*ketuiv1.Summary) bool {
	sortSummaries(set)
	for _, sum := range set {
		s.sent[types.UID(sum.GetRef().GetUid())] = sum
	}
	if !s.sendBatch(evAdded, set) {
		return false
	}
	return s.send(&ketuiv1.WatchEvent{Type: evSynced})
}

// diff applies the new state of some uids (nil = not a member) and sends the changes.
func (s *stream) diff(next map[types.UID]*ketuiv1.Summary) bool {
	var added, modified, deleted []*ketuiv1.Summary
	for uid, cur := range next {
		prev := s.sent[uid]
		switch {
		case cur != nil && prev == nil:
			added = append(added, cur)
			s.sent[uid] = cur
		case cur != nil && prev != nil:
			if prev != cur && (prev.ResourceVersion != cur.ResourceVersion || summaryContentChanged(prev, cur)) {
				modified = append(modified, cur)
			}
			s.sent[uid] = cur
		case cur == nil && prev != nil:
			deleted = append(deleted, prev)
			delete(s.sent, uid)
		}
	}
	sortSummaries(added)
	sortSummaries(modified)
	sortSummaries(deleted)
	return s.sendBatch(evAdded, added) && s.sendBatch(evModified, modified) && s.sendBatch(evDeleted, deleted)
}

// loop drives a stream: prepare() is retried until it has sent the snapshot, then every
// notification schedules a flush() at most watchBatchWindow later.
func (s *stream) loop(prepare func() bool, flush func() bool) {
	synced := false
	try := func() bool {
		if !s.emitStatus() {
			return false
		}
		if prepare() {
			synced = true
		}
		return true
	}
	if !try() {
		return
	}
	defer func() {
		if s.timer != nil {
			s.timer.Stop()
		}
	}()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.cs.done:
			if why := s.cs.doneWhy; why != nil {
				s.send(&ketuiv1.WatchEvent{Type: evStatus, Status: why})
			}
			return
		case <-s.signal:
			if !synced {
				if !try() {
					return
				}
				continue
			}
			if s.timer == nil {
				s.timer = s.m.clock.AfterFunc(watchBatchWindow, func() {
					select {
					case s.flush <- struct{}{}:
					default:
					}
				})
			}
		case <-s.flush:
			s.timer = nil
			if !s.emitStatus() || !flush() {
				return
			}
		}
	}
}

func sortSummaries(ss []*ketuiv1.Summary) {
	sort.Slice(ss, func(i, j int) bool {
		a, b := ss[i].GetRef(), ss[j].GetRef()
		if a.GetNamespace() != b.GetNamespace() {
			return a.GetNamespace() < b.GetNamespace()
		}
		if a.GetName() != b.GetName() {
			return a.GetName() < b.GetName()
		}
		return a.GetUid() < b.GetUid()
	})
}

// ---------- Watch ----------

func (m *manager) Watch(ctx context.Context, req *ketuiv1.WatchRequest) (<-chan *ketuiv1.WatchEvent, error) {
	cs, err := m.ctxState(req.GetContext())
	if err != nil {
		return nil, err
	}
	switch sel := req.GetSelector().(type) {
	case *ketuiv1.WatchRequest_Kind:
		ki, err := cs.resolve(ctx, sel.Kind.GetKind())
		if err != nil {
			return nil, err
		}
		if !canWatch(ki) {
			return nil, fmt.Errorf("%w: %s cannot be listed and watched", ErrInvalidRequest, ki.gvk.Kind)
		}
		lsel := labels.Everything()
		if ls := sel.Kind.GetLabelSelector(); ls != "" {
			if lsel, err = labels.Parse(ls); err != nil {
				return nil, fmt.Errorf("%w: label selector: %v", ErrInvalidRequest, err)
			}
		}
		if err := cs.acquire(); err != nil {
			return nil, err
		}
		s := newStream(m, cs, ctx)
		go s.runKind(ki, req.GetNamespaces(), lsel)
		return s.out, nil

	case *ketuiv1.WatchRequest_Related:
		from := sel.Related.GetFrom()
		ki, err := cs.resolve(ctx, from.GetKind())
		if err != nil {
			return nil, err
		}
		rel := sel.Related.GetRelation()
		if !relationApplies(ki.gvk.GroupKind(), rel) {
			return nil, fmt.Errorf("%w: %q for %s", ErrUnknownRelation, rel, ki.gvk.Kind)
		}
		if err := cs.acquire(); err != nil {
			return nil, err
		}
		s := newStream(m, cs, ctx)
		go s.runRelated(ki, from, rel)
		return s.out, nil

	default:
		return nil, fmt.Errorf("%w: watch needs a kind or related selector", ErrInvalidRequest)
	}
}

func canWatch(ki *kindInfo) bool {
	verbs := ki.kind.GetVerbs()
	if len(verbs) == 0 {
		return true
	}
	has := map[string]bool{}
	for _, v := range verbs {
		has[v] = true
	}
	return has["list"] && has["watch"]
}

func (s *stream) cleanup(unsub func()) {
	if unsub != nil {
		unsub()
	}
	s.leases.releaseAll()
	s.cs.release()
	close(s.out)
}

// runKind serves a KindSelector: incremental updates from the kind's informer(s).
func (s *stream) runKind(ki *kindInfo, namespaces []string, lsel labels.Selector) {
	var unsub func()
	defer func() { s.cleanup(unsub) }()

	keys := []informerKey{{gvr: ki.gvr}}
	if ki.gvr == gvrEvents {
		if !s.cs.waitLargeDecided(s.ctx.Done()) {
			s.endIfShutdown()
			return
		}
		keys = s.cs.eventKeys(namespaces)
	}
	keySet := map[informerKey]bool{}
	for _, k := range keys {
		keySet[k] = true
	}
	unsub = s.cs.subscribe(func(c change) {
		if !keySet[c.key] {
			return
		}
		if c.typ == changeObject {
			s.mu.Lock()
			s.dirty[c.uid] = struct{}{}
			s.mu.Unlock()
		}
		s.poke()
	})
	for _, k := range keys {
		s.leases.addFixed(s.cs.acquireKind(&kindInfo{gvr: k.gvr, gvk: ki.gvk, kind: ki.kind, printer: ki.printer}, k.ns))
	}

	nsSet := map[string]bool{}
	if ki.kind.GetNamespaced() {
		for _, n := range namespaces {
			if n != "" {
				nsSet[n] = true
			}
		}
	}
	match := func(sum *ketuiv1.Summary) bool {
		if sum == nil {
			return false
		}
		if len(nsSet) > 0 && !nsSet[sum.GetRef().GetNamespace()] {
			return false
		}
		return lsel.Empty() || lsel.Matches(labels.Set(sum.GetLabels()))
	}
	lookup := func(uid types.UID) *ketuiv1.Summary {
		for _, ci := range s.leases.all() {
			if sum := ci.summary(uid); sum != nil {
				return sum
			}
		}
		return nil
	}

	prepare := func() bool {
		if !s.leases.synced() {
			return false
		}
		s.mu.Lock()
		s.dirty = map[types.UID]struct{}{}
		s.mu.Unlock()
		seen := map[types.UID]bool{}
		var set []*ketuiv1.Summary
		for _, ci := range s.leases.all() {
			for _, sum := range ci.list() {
				uid := types.UID(sum.GetRef().GetUid())
				if !seen[uid] && match(sum) {
					seen[uid] = true
					set = append(set, sum)
				}
			}
		}
		return s.sendSnapshot(set)
	}
	flush := func() bool {
		s.mu.Lock()
		dirty := s.dirty
		s.dirty = map[types.UID]struct{}{}
		s.mu.Unlock()
		next := make(map[types.UID]*ketuiv1.Summary, len(dirty))
		for uid := range dirty {
			if cur := lookup(uid); match(cur) {
				next[uid] = cur
			} else {
				next[uid] = nil
			}
		}
		return s.diff(next)
	}
	s.loop(prepare, flush)
}

// endIfShutdown sends the shutdown STATUS if the Context was dropped.
func (s *stream) endIfShutdown() {
	if s.cs.isShutdown() && s.cs.doneWhy != nil {
		s.send(&ketuiv1.WatchEvent{Type: evStatus, Status: s.cs.doneWhy})
	}
}

// runRelated serves a RelatedSelector: the member set is re-evaluated whenever anything in the
// Context changes (batched), and membership changes are sent as ADDED/DELETED.
func (s *stream) runRelated(fromKI *kindInfo, from *ketuiv1.ResourceRef, rel string) {
	var unsub func()
	defer func() { s.cleanup(unsub) }()

	if !s.cs.waitLargeDecided(s.ctx.Done()) {
		s.endIfShutdown()
		return
	}
	unsub = s.cs.subscribe(func(c change) {
		s.mu.Lock()
		s.changed = true
		s.mu.Unlock()
		s.poke()
	})
	s.leases.addFixed(s.cs.acquireKind(fromKI, ""))

	compute := func() map[types.UID]*ketuiv1.Summary {
		s.mu.Lock()
		s.changed = false
		s.mu.Unlock()
		set := map[types.UID]*ketuiv1.Summary{}
		fromNode, ok := s.cs.findObject(fromKI.gvr, from.GetNamespace(), from.GetName(), from.GetUid())
		if !ok {
			s.leases.setDynamic(nil)
			if s.leases.synced() {
				s.extra = &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_NOT_FOUND,
					Message: fmt.Sprintf("%s %s not found", fromKI.gvk.Kind, refName(from))}
			}
			return set
		}
		s.extra = nil
		r := s.cs.evalRelation(s.ctx, fromNode, rel)
		s.leases.setDynamic(r.needs, r.soft...)
		for _, n := range r.members {
			set[n.uid()] = n.sum
		}
		return set
	}
	nextOf := func(set map[types.UID]*ketuiv1.Summary) map[types.UID]*ketuiv1.Summary {
		next := make(map[types.UID]*ketuiv1.Summary, len(set)+len(s.sent))
		for uid := range s.sent {
			next[uid] = nil
		}
		for uid, v := range set {
			next[uid] = v
		}
		return next
	}
	// prepare sends members as soon as the hard needs synced (ADDED), and SYNCED once the soft
	// ones (metadata-only `owned` candidates) synced or failed too.
	prepare := func() bool {
		set := compute()
		hard, all := s.leases.syncState()
		if !hard {
			return false
		}
		if !s.emitStatus() {
			return true // ctx done: loop ends on next select
		}
		if !s.diff(nextOf(set)) || !all {
			return false
		}
		return s.send(&ketuiv1.WatchEvent{Type: evSynced})
	}
	flush := func() bool {
		s.mu.Lock()
		changed := s.changed
		s.mu.Unlock()
		if !changed {
			return true
		}
		set := compute()
		return s.emitStatus() && s.diff(nextOf(set))
	}
	s.loop(prepare, flush)
}

func refName(r *ketuiv1.ResourceRef) string {
	if r.GetNamespace() == "" {
		return r.GetName()
	}
	return r.GetNamespace() + "/" + r.GetName()
}
