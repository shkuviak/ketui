// Package kube holds everything that talks to Kubernetes clusters: per-Context clients,
// the shared watch-based cache, Summaries, Relations and graphs.
//
// This file is the CONTRACT between internal/kube (cluster logic) and internal/server
// (Connect handlers, ops, lifecycle). Change it only together with both sides.
package kube

import (
	"context"
	"log/slog"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/diag"
)

// Clients gives access to one Context's API clients. All of them share the Context's client-side
// rate limiter (QPS/Burst set by Manager), so internal/server must use these clients and never
// build its own from kubeconfig.
type Clients struct {
	Context   string
	Config    *rest.Config // for SPDY exec / port-forward
	Typed     kubernetes.Interface
	Dynamic   dynamic.Interface
	Discovery discovery.CachedDiscoveryInterface
}

// ContextEvent tells listeners that the kubeconfig or a connection state changed.
// Listeners re-read Manager.Contexts().
type ContextEvent struct{}

// Manager is the Backend's cluster engine. One instance per Backend process.
// Every method is safe for concurrent use.
type Manager interface {
	// ContextKubeconfig is a standalone kubeconfig holding only this Context (as current), for
	// the programs KETUI runs.
	ContextKubeconfig(contextName string) ([]byte, error)

	// Contexts lists kubeconfig contexts with their ConnectionState. Protected/ReadOnly are NOT
	// filled here (internal/config owns them); internal/server merges them in.
	Contexts() []*ketuiv1.ContextInfo
	// SubscribeContexts sends a value whenever kubeconfig is reloaded or a connection state
	// changes. The channel is closed when ctx is done.
	SubscribeContexts(ctx context.Context) <-chan ContextEvent

	// Clients returns the rate-limited clients of a Context, building them on first use.
	Clients(contextName string) (*Clients, error)

	// Kinds lists the Context's kinds from discovery, with the columns of the kinds KETUI knows. A
	// custom kind has its additionalPrinterColumns once ResolveKind or a Watch has read them.
	Kinds(ctx context.Context, contextName string) ([]*ketuiv1.Kind, error)
	// BuiltinKinds lists the kinds KETUI knows without asking a cluster, as Kinds describes them.
	BuiltinKinds() []*ketuiv1.Kind
	// Prefetch reads, in the background, the first rows of kinds that may be opened next in a
	// Namespace Scope, so that their Watch has rows at once. A cold Context is left alone.
	Prefetch(contextName string, namespaces []string, kinds []*ketuiv1.KindRef) error
	// ResolveKind fills in the version/resource of a KindRef (preferred version if Version is empty)
	// and its columns. It asks the cluster about that kind only, so it doesn't wait for discovery.
	ResolveKind(ctx context.Context, contextName string, k *ketuiv1.KindRef) (schema.GroupVersionResource, *ketuiv1.Kind, error)

	// Namespaces lists the names of a Context's namespaces, sorted.
	Namespaces(ctx context.Context, contextName string) ([]string, error)

	// Relations lists the Relations that apply to a kind.
	Relations(k *ketuiv1.KindRef) []*ketuiv1.RelationInfo

	// Watch serves one Pane. It sends ADDED events for the current snapshot (batched), then
	// one SYNCED event, then changes as they happen (batched ≤100ms). While a kind loads, a first
	// page of it is ADDED early; MODIFIED and DELETED can then correct it before SYNCED. STATUS events report
	// forbidden/reconnecting/etc. The channel is closed when ctx is done or on a fatal error
	// (sent as STATUS first). It uses the shared cache; it never starts its own informer.
	Watch(ctx context.Context, req *ketuiv1.WatchRequest) (<-chan *ketuiv1.WatchEvent, error)

	// WatchGraph sends the full graph around the root at once, then again (debounced ≥250ms)
	// whenever a resource in the graph changes.
	WatchGraph(ctx context.Context, req *ketuiv1.WatchGraphRequest) (<-chan *ketuiv1.Graph, error)

	// WatchProblems sends every Problem in the Namespace Scope (cluster-scoped Nodes always
	// included), ranked severity desc then most recent first, from the warm cache (it warms the
	// Context like a Watch). The full list is sent at once, then again (debounced ≥500ms) only
	// when it changed. Rules: technical-specs §6.6.
	WatchProblems(ctx context.Context, req *ketuiv1.WatchProblemsRequest) (<-chan *ketuiv1.WatchProblemsResponse, error)

	// Search matches resource names in the Context's already-warm cache (every running informer,
	// events excluded), best first: exact > prefix > substring > subsequence (case-insensitive).
	// Namespaced kinds are limited to req.Namespaces (empty = all). limit <= 0 means 50.
	// It never starts informers: a cold Context returns nothing.
	Search(ctx context.Context, req *ketuiv1.SearchRequest) ([]*ketuiv1.Summary, error)

	// Summarize turns any object (typed or unstructured) into a Summary. Exposed for ops/tests.
	Summarize(contextName string, obj any) (*ketuiv1.Summary, error)

	// ActiveContexts returns the Contexts that are currently warm (have running informers).
	// The lifecycle code exits the process once this is empty and no clients are connected.
	ActiveContexts() []string

	// Close stops every informer.
	Close()
}

// Options configures NewManager (implemented in manager.go).
type Options struct {
	Kubeconfig       string       // explicit kubeconfig file; "" = discovery (sources.go)
	KubeconfigDir    string       // discovery directory; "" = ~/.kube
	Logger           *slog.Logger // kubeconfig warnings; nil = discard
	Tasks            *diag.Tasks  // records what the engine is doing; nil = not recorded
	QPS              float32      // per Context; default 20
	Burst            int          // per Context; default 40
	ContextIdle      int          // seconds without any Watch on a Context before its informers stop; default 600
	LazyKindIdle     int          // seconds without any Watch on a lazy kind before its informer stops; default 120
	LazyKindDelayMs  int          // delay before starting a lazy informer for a new Watch; default 300
	LargeClusterPods int          // above this many pods, events are watched per namespace; default 5000
}
