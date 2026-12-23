package kube

import (
	"sync"

	ketuiv1 "ketui/gen/ketui/v1"
)

// reads are the informers a result depends on, by what is lost without them. One listed twice counts as
// the most needed.
type reads struct {
	needs []informerKey // there is no result without them: their errors are the view's status
	named []informerKey // hold objects that a spec names (links.go): worth waiting for, unless they fail
	soft  []informerKey // may add to the result (`owned` candidates)
}

func (r *reads) need(keys ...informerKey) { r.needs = append(r.needs, keys...) }

func (r *reads) add(o reads) {
	r.needs = append(r.needs, o.needs...)
	r.named = append(r.named, o.named...)
	r.soft = append(r.soft, o.soft...)
}

// loadStage is what the leased informers are still loading: the most needed kind of read that isn't done.
type loadStage int

const (
	loadingNeeds loadStage = iota
	loadingNamed
	loadingSoft
	allLoaded
)

// leaseSet holds the informer leases of one liveView: fixed ones for its lifetime, and dynamic ones that
// follow what its content currently depends on.
type leaseSet struct {
	cs    *ctxState
	mu    sync.Mutex
	fixed map[informerKey]*cachedInformer
	dyn   map[informerKey]*cachedInformer
	stage map[informerKey]loadStage // of the dynamic leases
}

func newLeaseSet(cs *ctxState) *leaseSet {
	return &leaseSet{cs: cs, fixed: map[informerKey]*cachedInformer{}, dyn: map[informerKey]*cachedInformer{}}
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

// setDynamic leases what is read (and not fixed), and releases the dynamic leases no longer needed.
func (l *leaseSet) setDynamic(r reads) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.stage = map[informerKey]loadStage{}
	for _, group := range []struct {
		keys  []informerKey
		stage loadStage
	}{{r.soft, loadingSoft}, {r.named, loadingNamed}, {r.needs, loadingNeeds}} {
		for _, k := range group.keys {
			if _, ok := l.fixed[k]; !ok {
				l.stage[k] = group.stage
			}
		}
	}
	for k := range l.stage {
		if _, ok := l.dyn[k]; !ok {
			l.dyn[k] = l.cs.acquireKey(k)
		}
	}
	for k, ci := range l.dyn {
		if _, ok := l.stage[k]; !ok {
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

func (l *leaseSet) synced() bool { return l.loading() == allLoaded }

// loading says what is still awaited. What the content needs must sync; the rest is also done when it
// failed or stopped.
func (l *leaseSet) loading() loadStage {
	at := allLoaded
	for _, ci := range l.all() {
		stage := l.stageOf(ci.key)
		if stage < at && !ci.isSynced() && (stage == loadingNeeds || ci.getStatus() == nil && !ci.isStopped()) {
			at = stage
		}
	}
	return at
}

// stageOf is loadingNeeds for a fixed lease.
func (l *leaseSet) stageOf(k informerKey) loadStage {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.stage[k]
}

var statusRank = map[ketuiv1.StreamStatus_Code]int{
	ketuiv1.StreamStatus_CODE_AUTH_ERROR:   4,
	ketuiv1.StreamStatus_CODE_FORBIDDEN:    3,
	ketuiv1.StreamStatus_CODE_NOT_FOUND:    2,
	ketuiv1.StreamStatus_CODE_RECONNECTING: 1,
}

// status is the worst status of the informers the content needs (nil = OK).
func (l *leaseSet) status() *ketuiv1.StreamStatus {
	var worstSt *ketuiv1.StreamStatus
	for _, ci := range l.all() {
		if l.stageOf(ci.key) != loadingNeeds {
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
