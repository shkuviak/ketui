package kube

// backgroundLoads is how many kinds may load at once before the next core kind starts. Core kinds
// nobody looks at yet must not slow down the ones a Watch waits for: a big list keeps a small API
// server busy for seconds (`task perf` measures it).
const backgroundLoads = 1

// loadCoreLocked starts the next core kinds, in the order of builtins, while few kinds are loading.
// It runs again whenever a kind stops loading. Called with cs.mu held.
func (cs *ctxState) loadCoreLocked() {
	if !cs.warm || cs.cl == nil {
		return
	}
	loading := 0
	for _, ci := range cs.informers {
		if ci.loadingLocked() {
			loading++
		}
	}
	for _, b := range builtins {
		if loading >= backgroundLoads {
			return
		}
		ci := cs.informers[informerKey{gvr: b.gvr}]
		if ci == nil || !ci.core || ci.started {
			continue
		}
		ci.startLocked(cs.cl)
		loading++
	}
}

func (cs *ctxState) loadCore() {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	cs.loadCoreLocked()
}

// loadingLocked reports whether the informer runs and has neither its initial list nor an error.
// Called with cs.mu held.
func (ci *cachedInformer) loadingLocked() bool {
	return ci.started && !ci.stopped && !ci.isSynced() && ci.getStatus() == nil
}
