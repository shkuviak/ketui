package kube

import (
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/types"

	ketuiv1 "ketui/gen/ketui/v1"
)

// kindStream serves a KindSelector: incremental updates from the kind's informer(s), after early
// rows when the informer is still loading.
type kindStream struct {
	*stream
	ki         *kindInfo
	scope      []string        // as asked
	namespaces map[string]bool // empty = all namespaces
	sel        labels.Selector

	early   *earlyRows // nil once the informer has its list
	started time.Time

	mu    sync.Mutex
	dirty map[types.UID]struct{} // changed since the last send
}

func newKindStream(s *stream, ki *kindInfo, namespaces []string, sel labels.Selector) *kindStream {
	return &kindStream{stream: s, ki: ki, scope: namespaces, namespaces: namespaceSet(ki, namespaces), sel: sel,
		started: s.m.clock.Now(), dirty: map[types.UID]struct{}{}}
}

func (k *kindStream) start() bool {
	keys := []informerKey{{gvr: k.ki.gvr}}
	if k.ki.gvr == gvrEvents {
		keys = k.cs.eventKeys(k.scope)
	}
	k.lease(keys)
	if cl, err := k.cs.clients(); err == nil {
		go k.cs.readColumns(k.ctx, cl, k.ki)
	}
	if !k.leases.synced() {
		k.early = k.cs.startEarlyRows(k.ctx, k.ki, listNamespaces(k.namespaces), k.sel, k.poke)
		k.onEnd(k.early.stop)
	}
	return true
}

// namespaceSet is the Namespace Scope that applies to a kind (none for a cluster-scoped one).
func namespaceSet(ki *kindInfo, namespaces []string) map[string]bool {
	set := map[string]bool{}
	if !ki.kind.GetNamespaced() {
		return set
	}
	for _, n := range namespaces {
		if n != "" {
			set[n] = true
		}
	}
	return set
}

// listNamespaces are the namespaces to list for the scope: "" lists them all.
func listNamespaces(scope map[string]bool) []string {
	if len(scope) == 0 {
		return []string{""}
	}
	return sortedKeys(scope)
}

// lease leases the informers of keys and marks the objects that change in them.
func (k *kindStream) lease(keys []informerKey) {
	keySet := map[informerKey]bool{}
	for _, key := range keys {
		keySet[key] = true
	}
	k.follow(func(c change) bool {
		if keySet[c.key] && c.typ == changeObject {
			k.mu.Lock()
			k.dirty[c.uid] = struct{}{}
			k.mu.Unlock()
		}
		return keySet[c.key]
	})
	for _, key := range keys {
		k.leases.addFixed(k.cs.acquireKind(k.ki, key.ns))
	}
}

func (k *kindStream) match(sum *ketuiv1.Summary) bool {
	if sum == nil {
		return false
	}
	if len(k.namespaces) > 0 && !k.namespaces[sum.GetRef().GetNamespace()] {
		return false
	}
	return k.sel.Empty() || k.sel.Matches(labels.Set(sum.GetLabels()))
}

// lookup returns the cached Summary of a uid (nil = gone).
func (k *kindStream) lookup(uid types.UID) *ketuiv1.Summary {
	for _, ci := range k.leases.all() {
		if sum := ci.summary(uid); sum != nil {
			return sum
		}
	}
	return nil
}

// first sends the snapshot: the early rows when they complete the scope, else the informer's list.
func (k *kindStream) first() bool {
	if !k.emitStatus() {
		return false
	}
	if k.leases.synced() {
		return k.sendFullList() && k.sendSynced()
	}
	if k.early == nil {
		return false
	}
	rows, complete := k.early.take()
	wasEmpty := len(k.sent) == 0
	apply := k.diff
	if complete {
		apply = k.replace // rows of a remembered page may be gone
	}
	if !apply(byUID(rows)) {
		return false
	}
	if wasEmpty && len(k.sent) > 0 {
		k.logLoad("first rows sent")
	}
	if !complete || !k.sendSynced() {
		return false
	}
	k.logLoad("scope listed")
	return true
}

// sendFullList sends what the informer's list changes in the early rows: they may be older or newer.
func (k *kindStream) sendFullList() bool {
	k.takeDirty() // the list covers them
	if !k.replace(k.members()) {
		return false
	}
	if k.early != nil {
		k.early.stop()
		k.early = nil
		k.logLoad("kind synced")
	}
	return true
}

// logLoad says how long a kind that wasn't loaded yet has taken so far.
func (k *kindStream) logLoad(what string) {
	k.m.log.Info(what, "context", k.cs.name, "kind", k.ki.gvk.Kind, "rows", len(k.sent), "took", k.m.clock.Now().Sub(k.started))
}

// members are the cached Summaries that belong to the Watch.
func (k *kindStream) members() map[types.UID]*ketuiv1.Summary {
	set := map[types.UID]*ketuiv1.Summary{}
	for _, ci := range k.leases.all() {
		for _, sum := range ci.list() {
			if k.match(sum) {
				set[types.UID(sum.GetRef().GetUid())] = sum
			}
		}
	}
	return set
}

// update sends the changes. After early rows, there are none until the informer has its list.
func (k *kindStream) update() {
	if !k.emitStatus() {
		return
	}
	if k.early != nil {
		if k.leases.synced() {
			k.sendFullList()
		}
		return
	}
	dirty := k.takeDirty()
	next := make(map[types.UID]*ketuiv1.Summary, len(dirty))
	for uid := range dirty {
		if cur := k.lookup(uid); k.match(cur) {
			next[uid] = cur
		} else {
			next[uid] = nil
		}
	}
	k.diff(next)
}

// takeDirty returns the uids changed since the last call.
func (k *kindStream) takeDirty() map[types.UID]struct{} {
	k.mu.Lock()
	defer k.mu.Unlock()
	dirty := k.dirty
	k.dirty = map[types.UID]struct{}{}
	return dirty
}

func byUID(sums []*ketuiv1.Summary) map[types.UID]*ketuiv1.Summary {
	out := make(map[types.UID]*ketuiv1.Summary, len(sums))
	for _, sum := range sums {
		out[types.UID(sum.GetRef().GetUid())] = sum
	}
	return out
}
