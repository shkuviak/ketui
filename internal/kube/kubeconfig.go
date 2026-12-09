package kube

import (
	"encoding/json"
	"path/filepath"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	ketuiv1 "ketui/gen/ketui/v1"
)

// reloadDebounce groups the bursts of fsnotify events an editor or `kubectl config` produces.
const reloadDebounce = 200 * time.Millisecond

// watchKubeconfig watches the directories of the kubeconfig files (editors and kubectl replace
// files atomically, so watching the files themselves would lose track of them). A file added to
// the kubeconfig directory that matches the include globs is picked up too.
func (m *manager) watchKubeconfig() (func(), error) {
	w, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}
	for _, d := range m.sources.WatchDirs() {
		_ = w.Add(d) // a missing directory is fine: nothing to reload from it
	}
	done := make(chan struct{})
	var (
		mu    sync.Mutex
		timer *time.Timer
	)
	go func() {
		for {
			select {
			case <-done:
				return
			case ev, ok := <-w.Events:
				if !ok {
					return
				}
				abs, _ := filepath.Abs(ev.Name)
				if !m.sources.Matches(abs) {
					continue
				}
				mu.Lock()
				if timer != nil {
					timer.Stop()
				}
				timer = time.AfterFunc(reloadDebounce, m.reloadKubeconfig)
				mu.Unlock()
			case _, ok := <-w.Errors:
				if !ok {
					return
				}
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(done)
			_ = w.Close()
			mu.Lock()
			if timer != nil {
				timer.Stop()
			}
			mu.Unlock()
		})
	}, nil
}

// contextFingerprint captures everything that affects how a Context connects.
func contextFingerprint(raw *clientcmdapi.Config, name string) string {
	if raw == nil {
		return ""
	}
	c := raw.Contexts[name]
	if c == nil {
		return ""
	}
	b, _ := json.Marshal(struct {
		Ctx  *clientcmdapi.Context
		Clus *clientcmdapi.Cluster
		Auth *clientcmdapi.AuthInfo
	}{c, raw.Clusters[c.Cluster], raw.AuthInfos[c.AuthInfo]})
	return string(b)
}

// reloadKubeconfig re-reads kubeconfig. Contexts that disappeared or whose connection settings
// changed are dropped: their Watches end (STATUS first) and the Frontend reconnects.
func (m *manager) reloadKubeconfig() {
	l := m.load()
	raw := l.raw
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	old := m.raw
	var drop []*ctxState
	var removed []bool
	for name, cs := range m.contexts {
		if raw.Contexts[name] == nil {
			drop = append(drop, cs)
			removed = append(removed, true)
			delete(m.contexts, name)
		} else if contextFingerprint(old, name) != contextFingerprint(raw, name) {
			drop = append(drop, cs)
			removed = append(removed, false)
			delete(m.contexts, name)
		}
	}
	m.raw, m.origin, m.renamed = raw, l.origin, l.renamed
	m.mu.Unlock()
	for i, cs := range drop {
		why := &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_RECONNECTING, Message: "kubeconfig changed"}
		if removed[i] {
			why = &ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_NOT_FOUND, Message: "context removed from kubeconfig"}
		}
		cs.shutdown(why)
	}
	m.notifyContexts()
}
