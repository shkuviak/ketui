package kube

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic/dynamicinformer"
	"k8s.io/client-go/metadata/metadatainformer"
	"k8s.io/client-go/tools/cache"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/diag"
)

// pollInterval is how often sync/recovery waiters poll informer state (real time).
const pollInterval = 50 * time.Millisecond

// informerKey identifies one informer of a Context: a GVR, watched in all namespaces (ns == "") or in
// one: events on large clusters, and what link Relations read (links.go). meta marks a metadata-only
// informer started as an `owned` candidate (relations_owned.go); it coexists with a full informer of
// the same GVR.
type informerKey struct {
	gvr  schema.GroupVersionResource
	ns   string
	meta bool
}

// cachedInformer is one shared informer plus the Summaries of the objects it holds.
type cachedInformer struct {
	cs   *ctxState
	key  informerKey
	ki   *kindInfo
	core bool

	// Lifecycle, guarded by cs.mu.
	refs       int
	started    bool
	noColumns  bool // some Summaries were made before the kind's printer columns were read
	stopped    bool
	startTimer Timer
	idleTimer  Timer
	ctx        context.Context // of its requests; set once when started
	stop       context.CancelFunc
	informer   cache.SharedIndexInformer // set once when started
	loading    *diag.Task                // its first list; set once when started

	inView   atomic.Bool   // a view needs it, or did: its requests go before the background's
	syncedCh chan struct{} // closed once the initial list is in

	mu         sync.RWMutex
	summaries  map[types.UID]*ketuiv1.Summary
	synced     bool
	status     *ketuiv1.StreamStatus // nil = OK
	recovering bool
}

func newCachedInformer(cs *ctxState, key informerKey, ki *kindInfo, core bool) *cachedInformer {
	_, _, read := ki.printer.get()
	return &cachedInformer{
		cs: cs, key: key, ki: ki, core: core, noColumns: !read,
		syncedCh:  make(chan struct{}),
		summaries: map[types.UID]*ketuiv1.Summary{},
	}
}

func (ci *cachedInformer) isSynced() bool {
	ci.mu.RLock()
	defer ci.mu.RUnlock()
	return ci.synced
}

func (ci *cachedInformer) getStatus() *ketuiv1.StreamStatus {
	ci.mu.RLock()
	defer ci.mu.RUnlock()
	return ci.status
}

func (ci *cachedInformer) summary(uid types.UID) *ketuiv1.Summary {
	ci.mu.RLock()
	defer ci.mu.RUnlock()
	return ci.summaries[uid]
}

func (ci *cachedInformer) list() []*ketuiv1.Summary {
	ci.mu.RLock()
	defer ci.mu.RUnlock()
	out := make([]*ketuiv1.Summary, 0, len(ci.summaries))
	for _, s := range ci.summaries {
		out = append(out, s)
	}
	return out
}

func (ci *cachedInformer) count() int {
	ci.mu.RLock()
	defer ci.mu.RUnlock()
	return len(ci.summaries)
}

// byIndex returns the objects of an index value. Safe on a stopped informer (stale data).
func (ci *cachedInformer) byIndex(index, value string) []any {
	if ci.informer == nil {
		return nil
	}
	objs, err := ci.informer.GetIndexer().ByIndex(index, value)
	if err != nil {
		return nil
	}
	return objs
}

func (ci *cachedInformer) get(ns, name string) any {
	if ci.informer == nil {
		return nil
	}
	key := name
	if ns != "" {
		key = ns + "/" + name
	}
	obj, ok, err := ci.informer.GetIndexer().GetByKey(key)
	if err != nil || !ok {
		return nil
	}
	return obj
}

// summaryOf returns the cached Summary of an object of this informer, computing it if the
// event handler has not run yet.
func (ci *cachedInformer) summaryOf(obj any) *ketuiv1.Summary {
	acc, err := meta.Accessor(obj)
	if err != nil {
		return nil
	}
	if s := ci.summary(acc.GetUID()); s != nil && s.ResourceVersion == acc.GetResourceVersion() {
		return s
	}
	s, err := summarize(ci.cs.name, ci.ki, obj)
	if err != nil {
		return nil
	}
	return s
}

// resummarize makes the Summaries again, now that the printer columns are known.
func (ci *cachedInformer) resummarize() {
	for _, obj := range ci.informer.GetStore().List() {
		ci.upsert(obj)
	}
}

// start builds and runs the informer. Called with cs.mu held.
func (ci *cachedInformer) startLocked(cl *ctxClients) {
	if ci.started || ci.stopped {
		return
	}
	ci.started = true
	ci.ctx, ci.stop = context.WithCancel(withPriorityFunc(context.Background(), ci.priority))
	ci.loading = ci.cs.m.opts.Tasks.Begin(diag.Load, ci.cs.name, "Fetch "+ci.key.gvr.GroupResource().String(), ci.loadDetail())
	indexers := indexersFor(ci.key.gvr)
	var inf cache.SharedIndexInformer
	if ci.key.meta || metadataOnly[ci.key.gvr] {
		// `owned` candidates (key.meta): metadata is all they need.
		inf = metadatainformer.NewFilteredMetadataInformer(cl.bulk.meta, ci.key.gvr, ci.key.ns, 0, indexers, nil).Informer()
	} else {
		inf = dynamicinformer.NewFilteredDynamicInformer(cl.bulk.dynamic, ci.key.gvr, ci.key.ns, 0, indexers, nil).Informer()
	}
	_ = inf.SetWatchErrorHandler(func(_ *cache.Reflector, err error) { ci.onWatchError(err) })
	reg, _ := inf.AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc:    func(obj any) { ci.onUpsert(nil, obj) },
		UpdateFunc: func(old, obj any) { ci.onUpsert(old, obj) },
		DeleteFunc: ci.onDelete,
	})
	ci.informer = inf
	go inf.RunWithContext(ci.ctx)
	// Synced means our handler has seen the initial list (so Summaries are in), not only the store.
	hasSynced := inf.HasSynced
	if reg != nil {
		hasSynced = reg.HasSynced
	}
	go ci.waitSynced(hasSynced, ci.ctx.Done())
}

// loadDetail says what the informer reads, when it isn't whole objects of the whole cluster.
func (ci *cachedInformer) loadDetail() string {
	var parts []string
	if ci.key.ns != "" {
		parts = append(parts, "namespace "+ci.key.ns)
	}
	if ci.key.meta {
		parts = append(parts, "metadata only")
	}
	return strings.Join(parts, ", ")
}

// priority is the Priority of the informer's requests. Its list is of the whole cluster: the rows a
// user waits for come from the early rows.
func (ci *cachedInformer) priority() Priority {
	if ci.inView.Load() {
		return PriorityView
	}
	return PriorityBackground
}

// stopLocked stops the informer. Called with cs.mu held.
func (ci *cachedInformer) stopLocked() {
	if ci.stopped {
		return
	}
	ci.stopped = true
	if ci.startTimer != nil {
		ci.startTimer.Stop()
		ci.startTimer = nil
	}
	if ci.idleTimer != nil {
		ci.idleTimer.Stop()
		ci.idleTimer = nil
	}
	if ci.started {
		ci.stop()
	}
}

func (ci *cachedInformer) isStopped() bool {
	ci.cs.mu.Lock()
	defer ci.cs.mu.Unlock()
	return ci.stopped
}

func (ci *cachedInformer) waitSynced(hasSynced func() bool, stop <-chan struct{}) {
	t := time.NewTicker(pollInterval)
	defer t.Stop()
	for !hasSynced() {
		select {
		case <-stop:
			ci.loading.End(context.Canceled)
			return
		case <-t.C:
		}
	}
	ci.loading.End(nil)
	ci.mu.Lock()
	ci.synced = true
	ci.mu.Unlock()
	close(ci.syncedCh)
	ci.cs.loadCore()
	ci.cs.publish(change{typ: changeSynced, key: ci.key})
	ci.cs.recomputeConn()
}

func (ci *cachedInformer) onUpsert(old, obj any) {
	acc, err := meta.Accessor(obj)
	if err != nil {
		return
	}
	uid := acc.GetUID()
	ci.cs.learnOwnerKinds(ci.key.gvr, acc.GetOwnerReferences())
	if old != nil {
		if oacc, err := meta.Accessor(old); err == nil && oacc.GetResourceVersion() == acc.GetResourceVersion() {
			if ci.summary(uid) != nil {
				ci.clearStatus() // a relist delivered unchanged objects: the connection is back
				return
			}
		}
	}
	if ci.upsert(obj) {
		ci.clearStatus()
	}
}

// upsert keeps the Summary of an object and tells the Watches.
func (ci *cachedInformer) upsert(obj any) bool {
	s, err := summarize(ci.cs.name, ci.ki, obj)
	if err != nil {
		return false
	}
	uid := types.UID(s.GetRef().GetUid())
	ci.mu.Lock()
	ci.summaries[uid] = s
	ci.mu.Unlock()
	ci.cs.publish(change{typ: changeObject, key: ci.key, uid: uid, sum: s})
	return true
}

func (ci *cachedInformer) onDelete(obj any) {
	if t, ok := obj.(cache.DeletedFinalStateUnknown); ok {
		obj = t.Obj
	}
	acc, err := meta.Accessor(obj)
	if err != nil {
		return
	}
	uid := acc.GetUID()
	ci.mu.Lock()
	prev := ci.summaries[uid]
	delete(ci.summaries, uid)
	ci.mu.Unlock()
	ci.clearStatus()
	ci.cs.publish(change{typ: changeObject, key: ci.key, uid: uid, prev: prev})
}

// classifyWatchError maps a list/watch error to a stream status (nil = ignore).
func classifyWatchError(err error) *ketuiv1.StreamStatus {
	switch {
	case err == nil, errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF),
		apierrors.IsResourceExpired(err), apierrors.IsGone(err):
		return nil
	case apierrors.IsForbidden(err):
		return &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_FORBIDDEN, Message: err.Error()}
	case apierrors.IsUnauthorized(err):
		return &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_AUTH_ERROR, Message: err.Error()}
	case apierrors.IsNotFound(err):
		return &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_NOT_FOUND, Message: err.Error()}
	default:
		return &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_RECONNECTING, Message: err.Error()}
	}
}

func (ci *cachedInformer) onWatchError(err error) {
	st := classifyWatchError(err)
	if st == nil {
		return
	}
	switch st.Code {
	case ketuiv1.StreamStatus_CODE_FORBIDDEN, ketuiv1.StreamStatus_CODE_NOT_FOUND:
		ci.loading.End(err) // still retried, but nobody should wait for it
	default:
		ci.loading.Retrying(err)
	}
	ci.setStatus(st)
	if !ci.core && (st.Code == ketuiv1.StreamStatus_CODE_FORBIDDEN || st.Code == ketuiv1.StreamStatus_CODE_NOT_FOUND) {
		// Remember the denial so `owned`/`owner` stop asking for this kind for a while.
		ci.cs.markListDenied(ci.key.gvr)
		if ci.key.meta {
			// A best-effort candidate: drop it now instead of letting the reflector retry.
			go ci.cs.dropInformer(ci)
		}
	}
}

// dropInformer stops an informer and forgets it (its leases keep a stopped pointer).
func (cs *ctxState) dropInformer(ci *cachedInformer) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.informers[ci.key] == ci {
		delete(cs.informers, ci.key)
	}
	ci.stopLocked()
}

func (ci *cachedInformer) setStatus(st *ketuiv1.StreamStatus) {
	ci.mu.Lock()
	changed := ci.status == nil || ci.status.Code != st.Code || ci.status.Message != st.Message
	ci.status = st
	startRecovery := !ci.recovering && ci.informer != nil
	if startRecovery {
		ci.recovering = true
	}
	ci.mu.Unlock()
	if startRecovery {
		go ci.watchRecovery()
	}
	if changed {
		ci.cs.loadCore()
		ci.cs.publish(change{typ: changeStatus, key: ci.key})
		ci.cs.recomputeConn()
	}
}

// watchRecovery clears the error status once the reflector lists successfully again
// (its last-synced resource version moves), even if no object changed.
func (ci *cachedInformer) watchRecovery() {
	inf := ci.informer
	start := inf.LastSyncResourceVersion()
	t := time.NewTicker(pollInterval * 4)
	defer t.Stop()
	defer func() {
		ci.mu.Lock()
		ci.recovering = false
		ci.mu.Unlock()
	}()
	for {
		select {
		case <-ci.ctx.Done():
			return
		case <-t.C:
		}
		if ci.getStatus() == nil {
			return
		}
		if rv := inf.LastSyncResourceVersion(); rv != "" && rv != start {
			ci.clearStatus()
			return
		}
	}
}

func (ci *cachedInformer) clearStatus() {
	ci.mu.Lock()
	had := ci.status != nil
	ci.status = nil
	ci.mu.Unlock()
	if had {
		ci.cs.publish(change{typ: changeStatus, key: ci.key})
		ci.cs.recomputeConn()
	}
}

// ---------- change bus ----------

type changeType int

const (
	changeObject changeType = iota // an object was added/updated (sum set) or deleted (sum nil)
	changeSynced                   // an informer finished its initial list
	changeStatus                   // an informer's status changed
)

type change struct {
	typ  changeType
	key  informerKey
	uid  types.UID
	sum  *ketuiv1.Summary // new Summary; nil when deleted
	prev *ketuiv1.Summary // on delete: the last Summary
}

// subscribe registers fn for every change of the Context. fn must not block.
func (cs *ctxState) subscribe(fn func(change)) (unsubscribe func()) {
	cs.busMu.Lock()
	id := cs.nextSub
	cs.nextSub++
	cs.subs[id] = fn
	cs.busMu.Unlock()
	return func() {
		cs.busMu.Lock()
		delete(cs.subs, id)
		cs.busMu.Unlock()
	}
}

func (cs *ctxState) publish(c change) {
	cs.busMu.RLock()
	defer cs.busMu.RUnlock()
	for _, fn := range cs.subs {
		fn(c)
	}
}

// ---------- lifecycle ----------

// acquire marks one more Watch on the Context, warming it up if it was cold.
func (cs *ctxState) acquire() error {
	cl, err := cs.clients()
	if err != nil {
		return err
	}
	cs.mu.Lock()
	if cs.isShutdown() {
		cs.mu.Unlock()
		return ErrContextNotFound
	}
	cs.watchers++
	cs.coldGen++
	if cs.coldTimer != nil {
		cs.coldTimer.Stop()
		cs.coldTimer = nil
	}
	warmed := false
	if !cs.warm {
		cs.warmLocked(cl)
		warmed = true
	}
	cs.mu.Unlock()
	if warmed {
		cs.recomputeConn()
	}
	return nil
}

// release ends one Watch. When none is left, the Context goes cold after ContextIdle.
func (cs *ctxState) release() {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	cs.watchers--
	if cs.watchers > 0 || cs.isShutdown() {
		return
	}
	cs.coldGen++
	gen := cs.coldGen
	cs.coldTimer = cs.m.clock.AfterFunc(cs.m.contextIdle, func() { cs.goCold(gen) })
}

func (cs *ctxState) warmLocked(cl *ctxClients) {
	cs.warm = true
	cs.warmGen++
	cs.large = largeUnknown
	cs.largeDecided = make(chan struct{})
	for _, b := range builtins {
		if !b.core || b.gvr == gvrEvents {
			continue
		}
		key := informerKey{gvr: b.gvr}
		cs.informers[key] = newCachedInformer(cs, key, cs.kindByGVR(b.gvr), true)
	}
	pods := cs.informers[informerKey{gvr: gvrPods}]
	namespaces := cs.informers[informerKey{gvr: gvrNamespaces}]
	pods.inView.Store(true)
	namespaces.inView.Store(true)
	pods.startLocked(cl)       // always: their count decides how events are watched
	namespaces.startLocked(cl) // few, and needed to change scope
	cs.loadCoreLocked()
	go cs.decideLarge(cs.warmGen, pods, cs.largeDecided, cl)
}

// decideLarge waits for the pod list, then starts the cluster-wide events informer unless the
// cluster is large (then events are watched per namespace, on demand).
func (cs *ctxState) decideLarge(gen int, pods *cachedInformer, decided chan struct{}, cl *ctxClients) {
	t := time.NewTicker(pollInterval)
	defer t.Stop()
	for !pods.isSynced() && pods.getStatus() == nil {
		select {
		case <-pods.ctx.Done():
			return
		case <-t.C:
		}
	}
	n := pods.count()
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.warmGen != gen || !cs.warm {
		return
	}
	if n > cs.m.opts.LargeClusterPods {
		cs.large = largeYes
	} else {
		cs.large = largeNo
		key := informerKey{gvr: gvrEvents}
		if old := cs.informers[key]; old != nil {
			// A lazy all-namespace events informer may exist already: promote it.
			old.core = true
			old.refs = 0
			if old.idleTimer != nil {
				old.idleTimer.Stop()
				old.idleTimer = nil
			}
			old.startLocked(cl)
		} else {
			cs.informers[key] = newCachedInformer(cs, key, cs.kindByGVR(gvrEvents), true)
			cs.loadCoreLocked()
		}
	}
	close(decided)
}

const (
	largeUnknown = iota
	largeNo
	largeYes
)

// waitLargeDecided blocks until the Context knows whether it is a large cluster.
func (cs *ctxState) waitLargeDecided(done <-chan struct{}) bool {
	cs.mu.Lock()
	ch := cs.largeDecided
	cs.mu.Unlock()
	if ch == nil {
		return false
	}
	select {
	case <-ch:
		return true
	case <-done:
		return false
	case <-cs.done:
		return false
	}
}

func (cs *ctxState) isLarge() bool {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return cs.large == largeYes
}

func (cs *ctxState) isSmall() bool {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return cs.large == largeNo
}

// eventKeys returns the events informers covering namespaces (empty = all): one per namespace on a
// large cluster, and as long as the size of the cluster isn't known.
func (cs *ctxState) eventKeys(namespaces []string) []informerKey {
	if cs.isSmall() || len(namespaces) == 0 {
		return []informerKey{{gvr: gvrEvents}}
	}
	out := make([]informerKey, 0, len(namespaces))
	for _, ns := range namespaces {
		out = append(out, informerKey{gvr: gvrEvents, ns: ns})
	}
	return out
}

func (cs *ctxState) goCold(gen int) {
	cs.mu.Lock()
	if gen != cs.coldGen || cs.watchers > 0 || !cs.warm {
		cs.mu.Unlock()
		return
	}
	cs.stopAllLocked()
	cs.mu.Unlock()
	cs.recomputeConn()
}

func (cs *ctxState) stopAllLocked() {
	for k, ci := range cs.informers {
		ci.stopLocked()
		delete(cs.informers, k)
	}
	cs.pages.clear()
	cs.warm = false
	cs.warmGen++
	cs.large = largeUnknown
	if cs.coldTimer != nil {
		cs.coldTimer.Stop()
		cs.coldTimer = nil
	}
}

// acquireKey takes a lease on an informer. A core informer whose turn hasn't come yet
// (loadCoreLocked) starts LazyKindDelay later, and runs while the Context is warm; other (lazy)
// informers start LazyKindDelay after their first lease, if still leased then, and stop LazyKindIdle after their last lease.
func (cs *ctxState) acquireKey(key informerKey) *cachedInformer {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	ci := cs.informers[key]
	if ci == nil {
		ki := cs.kindByGVR(key.gvr)
		if ki == nil {
			ki = &kindInfo{gvr: key.gvr, kind: &ketuiv1.Kind{Group: key.gvr.Group, Version: key.gvr.Version, Resource: key.gvr.Resource}}
		}
		ci = newCachedInformer(cs, key, ki, false)
		cs.informers[key] = ci
	}
	if !ci.inView.Swap(true) && cs.cl != nil {
		cs.cl.requests.recheck()
	}
	if ci.core {
		cs.startSoonLocked(ci)
		return ci
	}
	ci.refs++
	if ci.idleTimer != nil {
		ci.idleTimer.Stop()
		ci.idleTimer = nil
	}
	cs.startSoonLocked(ci)
	return ci
}

// startSoonLocked starts an informer after LazyKindDelay, if it is still wanted then. The early rows
// of a Watch go first: on a busy API server they would wait behind the list of the whole cluster.
func (cs *ctxState) startSoonLocked(ci *cachedInformer) {
	if ci.started || ci.startTimer != nil || !cs.warm {
		return
	}
	ci.startTimer = cs.m.clock.AfterFunc(cs.m.lazyDelay, func() {
		cs.mu.Lock()
		defer cs.mu.Unlock()
		ci.startTimer = nil
		if cs.informers[ci.key] == ci && (ci.core || ci.refs > 0) && cs.cl != nil {
			ci.startLocked(cs.cl)
		}
	})
}

// acquireKind leases an informer, using a specific kindInfo (with printer columns).
func (cs *ctxState) acquireKind(ki *kindInfo, ns string) *cachedInformer {
	key := informerKey{gvr: ki.gvr, ns: ns}
	cs.mu.Lock()
	if cs.informers[key] == nil {
		cs.informers[key] = newCachedInformer(cs, key, ki, false)
	}
	cs.mu.Unlock()
	return cs.acquireKey(key)
}

func (cs *ctxState) releaseKey(ci *cachedInformer) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if ci.core || ci.stopped {
		return
	}
	ci.refs--
	if ci.refs > 0 {
		return
	}
	if !ci.started {
		ci.stopLocked()
		if cs.informers[ci.key] == ci {
			delete(cs.informers, ci.key)
		}
		return
	}
	ci.idleTimer = cs.m.clock.AfterFunc(cs.m.lazyIdle, func() {
		cs.mu.Lock()
		defer cs.mu.Unlock()
		if ci.refs > 0 || ci.core || cs.informers[ci.key] != ci {
			return
		}
		ci.stopLocked()
		delete(cs.informers, ci.key)
		cs.loadCoreLocked()
	})
}

// informer returns the informer of a key, started or not (nil = none).
func (cs *ctxState) informer(key informerKey) *cachedInformer {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return cs.informers[key]
}

// runningInformer returns the informer of a key if it runs (nil = not started, or stopped).
func (cs *ctxState) runningInformer(key informerKey) *cachedInformer {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if ci := cs.informers[key]; ci != nil && ci.started && !ci.stopped {
		return ci
	}
	return nil
}

// informersFor returns the running full informers of a GVR (several when some
// are of one namespace: events, link Relations). Metadata-only `owned` candidates are not included.
func (cs *ctxState) informersFor(gvr schema.GroupVersionResource) []*cachedInformer {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	var out []*cachedInformer
	for k, ci := range cs.informers {
		if k.gvr == gvr && !k.meta && ci.started && !ci.stopped {
			out = append(out, ci)
		}
	}
	return out
}

// allInformers returns every running full informer (metadata-only `owned` candidates excluded).
func (cs *ctxState) allInformers() []*cachedInformer { return cs.runningInformers(false) }

// runningInformers returns the running informers, with the metadata-only candidates if withMeta.
func (cs *ctxState) runningInformers(withMeta bool) []*cachedInformer {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	out := make([]*cachedInformer, 0, len(cs.informers))
	for k, ci := range cs.informers {
		if ci.started && !ci.stopped && (withMeta || !k.meta) {
			out = append(out, ci)
		}
	}
	return out
}

// recomputeConn derives the Context's ConnectionState from its informers.
func (cs *ctxState) recomputeConn() {
	cs.mu.Lock()
	state := ketuiv1.ConnectionState_CONNECTION_STATE_UNSPECIFIED
	msg := ""
	if cs.warm {
		state = ketuiv1.ConnectionState_CONNECTION_STATE_READY
		connecting, degraded, auth := false, "", ""
		for _, ci := range cs.informers {
			if ci.stopped {
				continue
			}
			st := ci.getStatus()
			switch {
			case st != nil && st.Code == ketuiv1.StreamStatus_CODE_AUTH_ERROR:
				auth = st.Message
			case st != nil && st.Code == ketuiv1.StreamStatus_CODE_RECONNECTING:
				degraded = st.Message
			case ci.core && !ci.isSynced() && st == nil:
				connecting = true
			}
		}
		switch {
		case auth != "":
			state, msg = ketuiv1.ConnectionState_CONNECTION_STATE_AUTH_ERROR, auth
		case degraded != "":
			state, msg = ketuiv1.ConnectionState_CONNECTION_STATE_DEGRADED, degraded
		case connecting:
			state = ketuiv1.ConnectionState_CONNECTION_STATE_CONNECTING
		}
	}
	changed := state != cs.connState || msg != cs.connErr
	cs.connState, cs.connErr = state, msg
	cs.mu.Unlock()
	if changed {
		cs.m.notifyContexts()
	}
}

func (cs *ctxState) isWarm() bool {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return cs.warm
}
