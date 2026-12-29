package kube

import (
	"context"
	"fmt"
	"slices"
	"sort"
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

// ---------- stream ----------

// stream is what kind and relation Watches share: the set of Summaries already sent, and the STATUS.
type stream struct {
	*live
	out chan *ketuiv1.WatchEvent

	sent       map[types.UID]*ketuiv1.Summary
	lastStatus ketuiv1.StreamStatus_Code
	extra      *ketuiv1.StreamStatus // stream-level status (e.g. relation `from` not found)
	notices    []string              // what a Relation's result may lack
	lastNotice []string
}

func newStream(ctx context.Context, m *manager, cs *ctxState) (*stream, error) {
	l, err := newLive(ctx, m, cs)
	if err != nil {
		return nil, err
	}
	return &stream{live: l, out: make(chan *ketuiv1.WatchEvent, watchBuffer), sent: map[types.UID]*ketuiv1.Summary{}, lastStatus: codeOK}, nil
}

// serve runs the Watch, and closes its channel at the end.
func (s *stream) serve(v liveView) <-chan *ketuiv1.WatchEvent {
	go func() {
		defer close(s.out)
		s.run(v, watchBatchWindow)
	}()
	return s.out
}

func (s *stream) dropped(why *ketuiv1.StreamStatus) {
	s.send(&ketuiv1.WatchEvent{Type: evStatus, Status: why})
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

// emitStatus sends a STATUS event when the stream's aggregated status or its notices changed.
func (s *stream) emitStatus() bool {
	st := s.extra
	if ls := s.leases.status(); ls != nil && (st == nil || statusRank[ls.Code] > statusRank[st.Code]) {
		st = ls
	}
	if st == nil {
		st = &ketuiv1.StreamStatus{Code: codeOK}
	}
	if st.Code == s.lastStatus && slices.Equal(s.notices, s.lastNotice) {
		return true
	}
	s.lastStatus, s.lastNotice = st.Code, s.notices
	return s.send(&ketuiv1.WatchEvent{Type: evStatus, Status: &ketuiv1.StreamStatus{Code: st.Code, Message: st.Message, Notices: s.notices}})
}

// replace makes set the whole content of the stream: it sends what differs from what was sent.
func (s *stream) replace(set map[types.UID]*ketuiv1.Summary) bool {
	next := make(map[types.UID]*ketuiv1.Summary, len(set)+len(s.sent))
	for uid := range s.sent {
		next[uid] = nil
	}
	for uid, sum := range set {
		next[uid] = sum
	}
	return s.diff(next)
}

func (s *stream) sendSynced() bool {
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
		ki, err := cs.find(sel.Kind.GetKind(), searchAgain) // its columns are read along with the first rows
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
		s, err := newStream(ctx, m, cs)
		if err != nil {
			return nil, err
		}
		return s.serve(newKindStream(s, ki, req.GetNamespaces(), lsel)), nil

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
		s, err := newStream(ctx, m, cs)
		if err != nil {
			return nil, err
		}
		return s.serve(&relatedStream{stream: s, fromKI: ki, from: from, rel: rel}), nil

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

// relatedStream serves a RelatedSelector: the member set is evaluated again whenever anything in the
// Context changes, and membership changes are sent as ADDED/DELETED.
type relatedStream struct {
	*stream
	fromKI *kindInfo
	from   *ketuiv1.ResourceRef
	rel    string
}

func (s *relatedStream) start() bool {
	s.follow(func(change) bool { return true })
	s.leases.addFixed(s.cs.acquireKind(s.fromKI, ""))
	return true
}

// compute returns the members, and what they still lack.
func (s *relatedStream) compute() (map[types.UID]*ketuiv1.Summary, loadStage) {
	var r relResult
	found := false
	stage := s.read(func() reads {
		var from node
		if from, found = s.cs.findObject(s.fromKI.gvr, s.from.GetNamespace(), s.from.GetName(), s.from.GetUid()); !found {
			r = relResult{}
			return reads{}
		}
		r = s.cs.evalRelation(s.ctx, from, s.rel)
		return r.reads
	})
	s.extra, s.notices = nil, r.notices
	if !found && stage == allLoaded {
		s.extra = &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_NOT_FOUND,
			Message: fmt.Sprintf("%s %s not found", s.fromKI.gvk.Kind, refName(s.from))}
	}
	set := map[types.UID]*ketuiv1.Summary{}
	for _, n := range r.members {
		set[n.uid()] = n.summary()
	}
	return set, stage
}

// first sends members as soon as what the Relation needs synced (ADDED), and SYNCED once the rest is done.
func (s *relatedStream) first() bool {
	if !s.emitStatus() {
		return false
	}
	set, stage := s.compute()
	if stage == loadingNeeds || !s.emitStatus() || !s.replace(set) {
		return false
	}
	return stage == allLoaded && s.sendSynced()
}

func (s *relatedStream) update() {
	if s.emitStatus() {
		set, _ := s.compute()
		_ = s.emitStatus() && s.replace(set)
	}
}

func refName(r *ketuiv1.ResourceRef) string {
	if r.GetNamespace() == "" {
		return r.GetName()
	}
	return r.GetNamespace() + "/" + r.GetName()
}
