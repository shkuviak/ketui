package kube

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	ketuiv1 "ketui/gen/ketui/v1"
)

// ctxState is everything the Manager keeps for one Context: clients, discovery, informers,
// lifecycle and connection state.
type ctxState struct {
	m    *manager
	name string

	done     chan struct{} // closed when the Context is dropped (kubeconfig change, Close)
	doneOnce sync.Once
	doneWhy  *ketuiv1.StreamStatus

	clMu sync.Mutex
	cl   *ctxClients // written under clMu and mu

	kinds kindCache
	pages firstPages
	// prefetching is held by the running Prefetch, so that one runs at a time.
	prefetching sync.Mutex
	owned       ownedState // learned owner kinds, denied lists, owner GET cache (relations_owned.go)

	loads atomic.Int64 // informers that finished their initial list, ever

	mu           sync.Mutex
	warm         bool
	warmGen      int
	watchers     int
	coldGen      int
	coldTimer    Timer
	informers    map[informerKey]*cachedInformer
	large        int
	largeDecided chan struct{}
	connState    ketuiv1.ConnectionState
	connErr      string

	busMu   sync.RWMutex
	subs    map[int]func(change)
	nextSub int
}

func (cs *ctxState) isShutdown() bool {
	select {
	case <-cs.done:
		return true
	default:
		return false
	}
}

// shutdown drops the Context: every informer stops and every Watch ends with why.
func (cs *ctxState) shutdown(why *ketuiv1.StreamStatus) {
	cs.doneOnce.Do(func() {
		cs.mu.Lock()
		cs.doneWhy = why
		cs.stopAllLocked()
		close(cs.done)
		cs.mu.Unlock()
	})
}

type deps struct {
	clock      Clock
	newClients clientFactory // nil = build from kubeconfig
	noWatch    bool          // don't watch kubeconfig files
}

type manager struct {
	opts        Options
	clock       Clock
	newClients  clientFactory
	contextIdle time.Duration
	lazyIdle    time.Duration
	lazyDelay   time.Duration

	sources Sources
	log     *slog.Logger

	mu       sync.Mutex
	raw      *clientcmdapi.Config
	loadErr  error
	origin   map[string]string // Context → kubeconfig file
	renamed  map[string]bool   // Contexts whose cluster or user was renamed when merging
	warnMu   sync.Mutex
	warned   map[string]bool // kubeconfig warnings already logged (warnMu)
	contexts map[string]*ctxState
	subs     map[chan ContextEvent]struct{}
	closed   bool

	stopWatch func()

	// problemMem remembers since when a workload has been degraded (problems.go).
	problemMem sync.Map
}

var _ Manager = (*manager)(nil)

// NewManager builds the cluster engine. Zero Options fields get their defaults.
func NewManager(opts Options) (Manager, error) {
	return newManager(opts, deps{})
}

func withDefaults(o Options) Options {
	if o.QPS <= 0 {
		o.QPS = 20
	}
	if o.Burst <= 0 {
		o.Burst = 40
	}
	if o.ContextIdle <= 0 {
		o.ContextIdle = 600
	}
	if o.LazyKindIdle <= 0 {
		o.LazyKindIdle = 120
	}
	if o.LazyKindDelayMs <= 0 {
		o.LazyKindDelayMs = 300
	}
	if o.LargeClusterPods <= 0 {
		o.LargeClusterPods = 5000
	}
	return o
}

func newManager(opts Options, d deps) (*manager, error) {
	opts = withDefaults(opts)
	m := &manager{
		opts:        opts,
		clock:       d.clock,
		contextIdle: time.Duration(opts.ContextIdle) * time.Second,
		lazyIdle:    time.Duration(opts.LazyKindIdle) * time.Second,
		lazyDelay:   time.Duration(opts.LazyKindDelayMs) * time.Millisecond,
		contexts:    map[string]*ctxState{},
		subs:        map[chan ContextEvent]struct{}{},
	}
	if m.clock == nil {
		m.clock = realClock{}
	}
	m.newClients = d.newClients
	if m.newClients == nil {
		m.newClients = m.realClients
	}
	m.log = opts.Logger
	if m.log == nil {
		m.log = slog.New(slog.DiscardHandler)
	}
	m.sources = ResolveSources(opts)
	m.warned = map[string]bool{}
	l := m.load()
	m.raw, m.origin, m.renamed = l.raw, l.origin, l.renamed
	if !d.noWatch {
		stop, err := m.watchKubeconfig()
		if err == nil {
			m.stopWatch = stop
		}
	}
	return m, nil
}

// load reads the kubeconfig files and logs new warnings (duplicate Contexts, broken files).
func (m *manager) load() loaded {
	l := loadFiles(m.sources.Files())
	m.warnMu.Lock()
	defer m.warnMu.Unlock()
	for _, w := range l.warnings {
		if !m.warned[w] {
			m.warned[w] = true
			m.log.Warn("kubeconfig: " + w)
		}
	}
	return l
}

// configAccess is where client-go persists refreshed credentials of a Context: its own file,
// unless its user was renamed when merging (the name would not match there).
func (m *manager) configAccess(contextName string) clientcmd.ConfigAccess {
	m.mu.Lock()
	defer m.mu.Unlock()
	f := m.origin[contextName]
	if f == "" || m.renamed[contextName] {
		return nil
	}
	return &clientcmd.ClientConfigLoadingRules{ExplicitPath: f}
}

func (m *manager) ContextKubeconfig(contextName string) ([]byte, error) {
	raw, _ := m.rawConfig()
	return contextKubeconfig(raw, contextName)
}

func (m *manager) rawConfig() (*clientcmdapi.Config, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.raw, m.loadErr
}

// ctxState returns the state of a kubeconfig Context, creating it on first use.
func (m *manager) ctxState(name string) (*ctxState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, ErrClosed
	}
	if cs := m.contexts[name]; cs != nil {
		return cs, nil
	}
	if name == "" || m.raw == nil || m.raw.Contexts[name] == nil {
		return nil, fmt.Errorf("%w: %q", ErrContextNotFound, name)
	}
	cs := &ctxState{
		m: m, name: name,
		done:      make(chan struct{}),
		informers: map[informerKey]*cachedInformer{},
		subs:      map[int]func(change){},
	}
	m.contexts[name] = cs
	return cs, nil
}

func (m *manager) Contexts() []*ketuiv1.ContextInfo {
	m.mu.Lock()
	raw := m.raw
	states := make(map[string]*ctxState, len(m.contexts))
	for k, v := range m.contexts {
		states[k] = v
	}
	m.mu.Unlock()
	if raw == nil {
		return nil
	}
	names := sortedKeys(raw.Contexts)
	out := make([]*ketuiv1.ContextInfo, 0, len(names))
	for _, n := range names {
		c := raw.Contexts[n]
		info := &ketuiv1.ContextInfo{
			Name:             n,
			Cluster:          c.Cluster,
			User:             c.AuthInfo,
			DefaultNamespace: firstNonEmpty(c.Namespace, "default"),
			Current:          raw.CurrentContext == n,
		}
		if cs := states[n]; cs != nil {
			cs.mu.Lock()
			info.State, info.Error = cs.connState, cs.connErr
			cs.mu.Unlock()
		}
		out = append(out, info)
	}
	return out
}

func (m *manager) SubscribeContexts(ctx context.Context) <-chan ContextEvent {
	ch := make(chan ContextEvent, 1)
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		close(ch)
		return ch
	}
	m.subs[ch] = struct{}{}
	m.mu.Unlock()
	go func() {
		<-ctx.Done()
		m.mu.Lock()
		if _, ok := m.subs[ch]; ok {
			delete(m.subs, ch)
			close(ch)
		}
		m.mu.Unlock()
	}()
	return ch
}

// notifyContexts wakes every SubscribeContexts listener (coalescing: never blocks).
func (m *manager) notifyContexts() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for ch := range m.subs {
		select {
		case ch <- ContextEvent{}:
		default:
		}
	}
}

func (m *manager) Clients(contextName string) (*Clients, error) {
	cs, err := m.ctxState(contextName)
	if err != nil {
		return nil, err
	}
	cl, err := cs.clients()
	if err != nil {
		return nil, err
	}
	return cl.pub, nil
}

func (m *manager) Kinds(ctx context.Context, contextName string) ([]*ketuiv1.Kind, error) {
	cs, err := m.ctxState(contextName)
	if err != nil {
		return nil, err
	}
	kinds, err := cs.kindsOf(false)
	if err != nil {
		return nil, err
	}
	return kindMessages(kinds), nil
}

func (m *manager) BuiltinKinds() []*ketuiv1.Kind { return kindMessages(builtinKinds()) }

func kindMessages(kinds []*kindInfo) []*ketuiv1.Kind {
	out := make([]*ketuiv1.Kind, len(kinds))
	for i, k := range kinds {
		out[i] = k.message()
	}
	return out
}

func (m *manager) ResolveKind(ctx context.Context, contextName string, k *ketuiv1.KindRef) (schema.GroupVersionResource, *ketuiv1.Kind, error) {
	cs, err := m.ctxState(contextName)
	if err != nil {
		return schema.GroupVersionResource{}, nil, err
	}
	ki, err := cs.resolve(ctx, k)
	if err != nil {
		return schema.GroupVersionResource{}, nil, err
	}
	return ki.gvr, ki.message(), nil
}

func (m *manager) Relations(k *ketuiv1.KindRef) []*ketuiv1.RelationInfo {
	return relationInfos(schema.GroupKind{Group: k.GetGroup(), Kind: k.GetKind()})
}

func (m *manager) Summarize(contextName string, obj any) (*ketuiv1.Summary, error) {
	return m.summarizeAny(contextName, obj)
}

func (m *manager) ActiveContexts() []string {
	m.mu.Lock()
	states := make([]*ctxState, 0, len(m.contexts))
	for _, cs := range m.contexts {
		states = append(states, cs)
	}
	m.mu.Unlock()
	var out []string
	for _, cs := range states {
		if cs.isWarm() {
			out = append(out, cs.name)
		}
	}
	sort.Strings(out)
	return out
}

func (m *manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	states := m.contexts
	m.contexts = map[string]*ctxState{}
	for ch := range m.subs {
		close(ch)
	}
	m.subs = map[chan ContextEvent]struct{}{}
	stop := m.stopWatch
	m.mu.Unlock()
	if stop != nil {
		stop()
	}
	for _, cs := range states {
		cs.shutdown(&ketuiv1.StreamStatus{Code: ketuiv1.StreamStatus_CODE_RECONNECTING, Message: "backend shutting down"})
	}
}
