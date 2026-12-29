package kube

import (
	"context"
	"fmt"
	"net"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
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
// metadata-only informers.
type ctxClients struct {
	pub  *Clients
	meta metadata.Interface
	// direct asks the cluster at each call; pub.Discovery always fetches every group.
	direct discovery.DiscoveryInterface
	// bulk is for the informers: their lists of the whole cluster have a connection of their own.
	bulk bulkClients
	// requests orders the requests of pub, meta and bulk (nil with fake clients).
	requests *scheduler
}

// bulkClients read whole clusters. On the connection of the other clients, megabytes of their answers
// would be queued in the socket, and what the user opens would wait behind them.
type bulkClients struct {
	dynamic dynamic.Interface
	meta    metadata.Interface
}

func newBulkClients(cfg *rest.Config) (b bulkClients, err error) {
	c := rest.CopyConfig(cfg)
	if c.Dial == nil {
		// client-go shares a connection between equal configs: a dialer of its own sets this one apart.
		c.Dial = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	}
	hc, err := rest.HTTPClientFor(c)
	if err != nil {
		return b, err
	}
	if b.dynamic, err = dynamic.NewForConfigAndClient(c, hc); err != nil {
		return b, err
	}
	b.meta, err = metadata.NewForConfigAndClient(c, hc)
	return b, err
}

// restOfList is what a page leaves to read.
type restOfList struct {
	next string // the token of the next page; "" = this was the last one
	left *int64 // how many objects; nil = the server doesn't say (it can't with a label selector)
}

func restOf(l metav1.ListInterface) restOfList {
	return restOfList{next: l.GetContinue(), left: l.GetRemainingItemCount()}
}

// listPage reads a page of a resource's objects (ns "" = all namespaces), in the form its informer
// holds: metadata for the metadataOnly kinds, else unstructured. rest is what comes after it
// ("" = this was the last).
func (cl *ctxClients) listPage(ctx context.Context, gvr schema.GroupVersionResource, ns string, opts metav1.ListOptions) (objs []any, rest restOfList, err error) {
	if metadataOnly[gvr] {
		list, err := cl.meta.Resource(gvr).Namespace(ns).List(ctx, opts)
		if err != nil {
			return nil, restOfList{}, err
		}
		return pointers(list.Items), restOf(list), nil
	}
	list, err := cl.pub.Dynamic.Resource(gvr).Namespace(ns).List(ctx, opts)
	if err != nil {
		return nil, restOfList{}, err
	}
	return pointers(list.Items), restOf(list), nil
}

func pointers[T any](items []T) []any {
	out := make([]any, len(items))
	for i := range items {
		out[i] = &items[i]
	}
	return out
}

// clientFactory builds the clients of a Context. Tests replace it with fakes.
type clientFactory func(contextName string) (*ctxClients, error)

// restConfigFor builds the rest.Config of a Context from the loaded kubeconfig.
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
	if cfg.UserAgent == "" {
		cfg.UserAgent = "ketui"
	}
	return cfg, nil
}

// Discovery may take one request per API group. It has its own limits (kubectl's), so that it
// neither waits for the lists of the Context nor holds them up.
const (
	discoveryQPS   = 50
	discoveryBurst = 300
)

func discoveryConfig(cfg *rest.Config) *rest.Config {
	c := rest.CopyConfig(cfg)
	c.QPS, c.Burst = discoveryQPS, discoveryBurst
	c.RateLimiter = flowcontrol.NewTokenBucketRateLimiter(discoveryQPS, discoveryBurst)
	return c
}

func (m *manager) realClients(contextName string) (*ctxClients, error) {
	cfg, err := m.restConfigFor(contextName)
	if err != nil {
		return nil, err
	}
	m.trackRequests(contextName, cfg)
	disc, err := discovery.NewDiscoveryClientForConfig(discoveryConfig(cfg))
	if err != nil {
		return nil, err
	}
	// Every other client of the Context goes through one scheduler (internal/server's too: they use
	// Config).
	requests := newScheduler(m.clock, m.opts.QPS, m.opts.Burst)
	requests.tasks, requests.context = m.opts.Tasks, contextName
	requests.schedule(cfg)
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
	bulk, err := newBulkClients(cfg)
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
		meta:     meta,
		direct:   disc,
		bulk:     bulk,
		requests: requests,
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
