package kube

import (
	"time"

	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/types"

	ketuiv1 "ketui/gen/ketui/v1"
)

// kindStream serves a KindSelector: incremental updates from the kind's informer(s), after a first
// page of rows when the informer is still loading.
type kindStream struct {
	*stream
	ki         *kindInfo
	namespaces map[string]bool // empty = all namespaces
	sel        labels.Selector

	first   *firstPage // nil when the kind was already loaded
	started time.Time
}

// runKind serves one kind until the Watch ends.
func (s *stream) runKind(ki *kindInfo, namespaces []string, sel labels.Selector) {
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
	k := &kindStream{stream: s, ki: ki, namespaces: namespaceSet(ki, namespaces), sel: sel, started: s.m.clock.Now()}
	unsub = k.follow(keys)
	if !s.leases.synced() {
		k.first = s.cs.startFirstPage(s.ctx, ki, k.listNamespaces(), sel, s.poke)
		defer k.first.stop()
	}
	s.loop(k.prepare, k.flush)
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
func (k *kindStream) listNamespaces() []string {
	if len(k.namespaces) == 0 {
		return []string{""}
	}
	return sortedKeys(k.namespaces)
}

// follow leases the informers of keys and marks the stream dirty when they change.
func (k *kindStream) follow(keys []informerKey) (unsubscribe func()) {
	keySet := map[informerKey]bool{}
	for _, key := range keys {
		keySet[key] = true
	}
	unsubscribe = k.cs.subscribe(func(c change) {
		if !keySet[c.key] {
			return
		}
		if c.typ == changeObject {
			k.mu.Lock()
			k.dirty[c.uid] = struct{}{}
			k.mu.Unlock()
		}
		k.poke()
	})
	for _, key := range keys {
		k.leases.addFixed(k.cs.acquireKind(k.ki, key.ns))
	}
	return unsubscribe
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

// prepare sends the first page while the informer loads. Once it is loaded, it sends what the full
// list changes (the page may be older or newer than it), then SYNCED.
func (k *kindStream) prepare() bool {
	if !k.leases.synced() {
		k.sendFirstPage()
		return false
	}
	k.takeDirty() // the full list below covers them
	if !k.replace(k.members()) || !k.sendSynced() {
		return false
	}
	if k.first != nil {
		k.first.stop()
		k.logLoad("kind synced")
	}
	return true
}

func (k *kindStream) sendFirstPage() {
	if k.first == nil {
		return
	}
	rows := byUID(k.first.take())
	if len(rows) == 0 {
		return
	}
	wasEmpty := len(k.sent) == 0
	if k.diff(rows) && wasEmpty {
		k.logLoad("first rows sent")
	}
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

func (k *kindStream) flush() bool {
	dirty := k.takeDirty()
	next := make(map[types.UID]*ketuiv1.Summary, len(dirty))
	for uid := range dirty {
		if cur := k.lookup(uid); k.match(cur) {
			next[uid] = cur
		} else {
			next[uid] = nil
		}
	}
	return k.diff(next)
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
