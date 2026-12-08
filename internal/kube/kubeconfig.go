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

// kubeconfigFiles lists the files the loading rules read.
func (m *manager) kubeconfigFiles() []string {
	if m.rules.ExplicitPath != "" {
		return []string{m.rules.ExplicitPath}
	}
	return m.rules.GetLoadingPrecedence()
}

// watchKubeconfig watches the directories of the kubeconfig files (editors and kubectl replace
// files atomically, so watching the files themselves would lose track of them).
func (m *manager) watchKubeconfig() (func(), error) {
	w, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}
	files := map[string]bool{}
	dirs := map[string]bool{}
	for _, f := range m.kubeconfigFiles() {
		abs, err := filepath.Abs(f)
		if err != nil {
			continue
		}
		files[abs] = true
		dirs[filepath.Dir(abs)] = true
	}
	for d := range dirs {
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
				if !files[abs] {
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
	raw, err := m.rules.Load()
	if raw == nil {
		raw = clientcmdapi.NewConfig()
	}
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
	m.raw, m.loadErr = raw, err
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
