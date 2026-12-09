package kube

import (
	"fmt"

	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/util/flowcontrol"
)

// ctxClients are the clients of one Context: the public set plus the metadata client used by
// the Secrets informer.
type ctxClients struct {
	pub  *Clients
	meta metadata.Interface
}

// clientFactory builds the clients of a Context. Tests replace it with fakes.
type clientFactory func(contextName string) (*ctxClients, error)

// restConfigFor builds the rate-limited rest.Config of a Context from the loaded kubeconfig.
func (m *manager) restConfigFor(contextName string) (*rest.Config, error) {
	raw, _ := m.rawConfig()
	if raw == nil {
		return nil, fmt.Errorf("%w: %s", ErrContextNotFound, contextName)
	}
	if _, ok := raw.Contexts[contextName]; !ok {
		return nil, fmt.Errorf("%w: %s", ErrContextNotFound, contextName)
	}
	cc := clientcmd.NewNonInteractiveClientConfig(*raw, contextName, &clientcmd.ConfigOverrides{}, m.configAccess(contextName))
	cfg, err := cc.ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("context %s: %w", contextName, err)
	}
	cfg.QPS = m.opts.QPS
	cfg.Burst = m.opts.Burst
	// One limiter shared by every client of the Context (and by internal/server, which uses Config).
	cfg.RateLimiter = flowcontrol.NewTokenBucketRateLimiter(m.opts.QPS, m.opts.Burst)
	if cfg.UserAgent == "" {
		cfg.UserAgent = "ketui"
	}
	return cfg, nil
}

func (m *manager) realClients(contextName string) (*ctxClients, error) {
	cfg, err := m.restConfigFor(contextName)
	if err != nil {
		return nil, err
	}
	typed, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	meta, err := metadata.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	disc, err := discovery.NewDiscoveryClientForConfig(cfg)
	if err != nil {
		return nil, err
	}
	return &ctxClients{
		pub: &Clients{
			Context:   contextName,
			Config:    cfg,
			Typed:     typed,
			Dynamic:   dyn,
			Discovery: memory.NewMemCacheClient(disc),
		},
		meta: meta,
	}, nil
}

// clients returns (building once) the clients of the Context.
func (cs *ctxState) clients() (*ctxClients, error) {
	cs.clMu.Lock()
	defer cs.clMu.Unlock()
	if cs.cl != nil {
		return cs.cl, nil
	}
	cl, err := cs.m.newClients(cs.name)
	if err != nil {
		return nil, err
	}
	cs.mu.Lock()
	cs.cl = cl
	cs.mu.Unlock()
	return cl, nil
}
